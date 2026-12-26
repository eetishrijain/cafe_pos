'use strict';
/*  Café POS server – zero dependencies. Needs Node 22.13+ (uses built-in SQLite).
    Env: PORT (3000) · POS_PASSWORD (login password, strongly recommended) · DATA_DIR (./data) · POS_TZ (Asia/Kolkata)  */
const VERSION = '2.0.0';
const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = process.env.POS_PASSWORD || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DEFAULT_TZ = process.env.POS_TZ || 'Asia/Kolkata';
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'pos.db'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
db.exec(`
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS menu(id TEXT PRIMARY KEY, pos INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, draft_id TEXT UNIQUE NOT NULL, bill_seq INTEGER UNIQUE NOT NULL,
  business_date TEXT NOT NULL, token_seq INTEGER NOT NULL, json TEXT NOT NULL,
  UNIQUE(business_date, token_seq));
CREATE TABLE IF NOT EXISTS print_jobs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, kind TEXT NOT NULL, reprint INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, error TEXT, batch TEXT,
  created_ms INTEGER NOT NULL, claimed_ms INTEGER, retry_at INTEGER NOT NULL DEFAULT 0, done_ms INTEGER);
CREATE INDEX IF NOT EXISTS print_jobs_status ON print_jobs(status, id);
CREATE INDEX IF NOT EXISTS print_jobs_batch ON print_jobs(batch);
`);

class ApiError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }
const uid = () => crypto.randomUUID();
const pad = (n, w) => String(n).padStart(w, '0');
const toCents = v => Math.round(Number(v) * 100);
const gm = (k, d) => { const r = db.prepare('SELECT value FROM meta WHERE key=?').get(k); return r ? JSON.parse(r.value) : d; };
const sm = (k, v) => db.prepare('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, JSON.stringify(v));
const bump = () => sm('rev', gm('rev', 0) + 1);
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}

const DEFAULT_SETTINGS = { name: 'My Café', address: '', footer: 'Thank you! Visit again.', currency: '₹', paper: '80', dayStart: 0, resetTokens: true, autoKot: false, timezone: DEFAULT_TZ,
  taxName: 'GST', taxPercent: 0, taxInclusive: true, taxId: '', printMode: 'browser', autoPrint: true };
const getSettings = () => ({ ...DEFAULT_SETTINGS, ...gm('settings', {}) });
const validTz = tz => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch (e) { return false; } };
function businessDate(d, startHour, tz) {
  const x = new Date(d.getTime() - (Number(startHour) || 0) * 3600000);
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(x);
}

// Menu: the café's 16 items. Runs once per database; orders are never touched.
const MENU16 = [
  ['Nachos', 159, 'Snacks'], ['Fried Momos', 119, 'Momos'], ['Afghani Momos', 159, 'Momos'], ['Gravy Momos', 149, 'Momos'],
  ['Veg Spring Roll', 149, 'Snacks'], ['Tea', 35, 'Hot Drinks'], ['Hot Coffee', 40, 'Hot Drinks'], ['Corn Masala', 89, 'Snacks'],
  ['Blue Lagoon Mojito', 149, 'Mojitos & Coolers'], ['Kiwi Mojito', 159, 'Mojitos & Coolers'], ['Masala Coke', 129, 'Mojitos & Coolers'],
  ['Kala Khatta Mojito', 149, 'Mojitos & Coolers'], ['Passion Fruit Lemonade Fizz', 169, 'Mojitos & Coolers'],
  ['Masala Maggie', 99, 'Maggie & Pasta'], ['Cheese Corn Maggie', 139, 'Maggie & Pasta'], ['White Sauce Pasta', 189, 'Maggie & Pasta']];
if (!gm('menu16', false)) {
  tx(() => {
    db.exec('DELETE FROM menu');
    MENU16.forEach(([name, price, category], i) => {
      const id = uid();
      db.prepare('INSERT INTO menu(id,pos,json) VALUES(?,?,?)').run(id, i, JSON.stringify({ id, name, price, category, image: '', available: true }));
    });
    if (!gm('seeded', false)) { sm('seeded', true); sm('settings', getSettings()); sm('counters', { bill: 0, tokenDate: '', token: 0 }); }
    sm('menu16', true); bump();
  });
}

// automatic database snapshots (hourly stamp, kept ~a week)
function autoBackup() {
  try {
    const dir = path.join(DATA_DIR, 'backups'); fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 13).replace(/[-T:]/g, '');
    const f = path.join(dir, `pos-${stamp}.db`); if (fs.existsSync(f)) return;
    db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`);
    const files = fs.readdirSync(dir).filter(x => x.startsWith('pos-')).sort();
    while (files.length > 30) fs.unlinkSync(path.join(dir, files.shift()));
  } catch (e) { console.error('Backup failed:', e.message); }
}
autoBackup(); setInterval(autoBackup, 6 * 3600 * 1000).unref();
db.prepare('DELETE FROM print_jobs WHERE created_ms < ?').run(Date.now() - 30 * 86400000);

/* ---------- print agent status (in memory; the agent polls every second) ---------- */
let agentSeen = null;
const agentInfo = () => agentSeen ? { online: Date.now() - agentSeen.at < 20000, at: agentSeen.at, printer: agentSeen.printer, paper: agentSeen.paper, id: agentSeen.id, version: agentSeen.version } : { online: false };

function state() {
  const st = getSettings(), now = new Date();
  const d1 = businessDate(now, st.dayStart, st.timezone), d2 = businessDate(new Date(now.getTime() - 86400000), st.dayStart, st.timezone);
  return {
    rev: gm('rev', 0), version: VERSION,
    menu: db.prepare('SELECT json FROM menu ORDER BY pos, rowid').all().map(r => JSON.parse(r.json)),
    orders: db.prepare('SELECT json FROM orders WHERE business_date IN (?,?) ORDER BY bill_seq').all(d1, d2).map(r => JSON.parse(r.json)),
    settings: st, counters: gm('counters', { bill: 0, tokenDate: '', token: 0 }), agent: agentInfo()
  };
}
function fullDump() {
  return { app: 'cafe-pos', version: 2, exportedAt: new Date().toISOString(),
    menu: db.prepare('SELECT json FROM menu ORDER BY pos, rowid').all().map(r => JSON.parse(r.json)),
    orders: db.prepare('SELECT json FROM orders ORDER BY bill_seq').all().map(r => JSON.parse(r.json)),
    settings: getSettings(), counters: gm('counters', { bill: 0, tokenDate: '', token: 0 }) };
}
function queryOrders(p) {
  const lim = Math.min(Number(p.limit) || 300, 1000);
  let rows;
  if (p.q) {
    const m = String(p.q).trim().match(/^(?:bill-?)?0*(\d+)$/i); if (!m) return [];
    const n = Number(m[1]);
    rows = p.date ? db.prepare('SELECT json FROM orders WHERE (bill_seq=? OR token_seq=?) AND business_date=? ORDER BY bill_seq DESC LIMIT ?').all(n, n, p.date, lim)
      : db.prepare('SELECT json FROM orders WHERE (bill_seq=? OR token_seq=?) ORDER BY bill_seq DESC LIMIT ?').all(n, n, lim);
  } else if (p.date) rows = db.prepare('SELECT json FROM orders WHERE business_date=? ORDER BY bill_seq DESC LIMIT ?').all(p.date, lim);
  else rows = db.prepare('SELECT json FROM orders ORDER BY bill_seq DESC LIMIT ?').all(lim);
  let list = rows.map(r => JSON.parse(r.json));
  if (p.status === 'cancelled') list = list.filter(o => o.status === 'cancelled');
  else if (p.status === 'paid') list = list.filter(o => o.status === 'confirmed' && o.payment.status === 'Paid');
  else if (p.status === 'unpaid') list = list.filter(o => o.status === 'confirmed' && o.payment.status !== 'Paid');
  return list;
}
function report(date) {
  const rows = db.prepare('SELECT json FROM orders WHERE business_date=? ORDER BY bill_seq').all(date).map(r => JSON.parse(r.json));
  const r = { date, orders: 0, cancelled: 0, cancelledAmount: 0, gross: 0, tax: 0, net: 0, byPayment: { Cash: { count: 0, amount: 0 }, Card: { count: 0, amount: 0 }, UPI: { count: 0, amount: 0 }, Unpaid: { count: 0, amount: 0 } }, items: [], firstBill: '', lastBill: '' };
  const items = new Map();
  for (const o of rows) {
    const total = toCents(o.total);
    if (!r.firstBill) r.firstBill = o.billNo; r.lastBill = o.billNo;
    if (o.status === 'cancelled') { r.cancelled++; r.cancelledAmount += total; continue; }
    const tax = toCents(o.tax ? o.tax.amount : 0);
    r.orders++; r.gross += total; r.tax += tax; r.net += total - tax;
    const k = o.payment.status === 'Paid' ? (o.payment.method || 'Cash') : 'Unpaid';
    (r.byPayment[k] = r.byPayment[k] || { count: 0, amount: 0 }); r.byPayment[k].count++; r.byPayment[k].amount += total;
    for (const i of o.items) { const e = items.get(i.name) || { name: i.name, qty: 0, amount: 0 }; e.qty += i.qty; e.amount += toCents(i.lineTotal); items.set(i.name, e); }
  }
  const c = x => x / 100;
  r.gross = c(r.gross); r.tax = c(r.tax); r.net = c(r.net); r.cancelledAmount = c(r.cancelledAmount);
  for (const k of Object.keys(r.byPayment)) r.byPayment[k].amount = c(r.byPayment[k].amount);
  r.items = [...items.values()].sort((a, b) => b.qty - a.qty).map(e => ({ ...e, amount: c(e.amount) }));
  return r;
}

/* ---------- print queue ---------- */
function enqueue(orderId, kinds, reprint, batch) {
  const ins = db.prepare('INSERT INTO print_jobs(order_id,kind,reprint,status,batch,created_ms) VALUES(?,?,?,?,?,?)');
  for (const k of kinds) ins.run(orderId, k, reprint ? 1 : 0, 'pending', batch, Date.now());
}
function claimJob() {
  return tx(() => {
    const now = Date.now();
    db.prepare("UPDATE print_jobs SET status='pending', retry_at=0 WHERE status='printing' AND claimed_ms < ?").run(now - 60000);
    db.prepare("UPDATE print_jobs SET status='expired', error='Not printed within 10 minutes' WHERE status='pending' AND created_ms < ?").run(now - 600000);
    if (db.prepare("SELECT 1 FROM print_jobs WHERE status='printing'").get()) return null;
    const j = db.prepare("SELECT * FROM print_jobs WHERE status='pending' AND retry_at<=? ORDER BY id LIMIT 1").get(now);
    if (!j) return null;
    db.prepare("UPDATE print_jobs SET status='printing', claimed_ms=?, attempts=attempts+1 WHERE id=?").run(now, j.id);
    return { job: { id: j.id, kind: j.kind, reprint: !!j.reprint, batch: j.batch, attempt: j.attempts + 1 }, order: j.order_id ? loadOrder(j.order_id) : null };
  });
}
function jobResult(id, ok, error) {
  tx(() => {
    const j = db.prepare('SELECT * FROM print_jobs WHERE id=?').get(id);
    if (!j) throw new ApiError(404, 'Job not found.');
    if (ok) db.prepare("UPDATE print_jobs SET status='done', done_ms=?, error=NULL WHERE id=?").run(Date.now(), id);
    else if (j.attempts >= 3) db.prepare("UPDATE print_jobs SET status='failed', error=? WHERE id=?").run(String(error || 'Print failed').slice(0, 200), id);
    else db.prepare("UPDATE print_jobs SET status='pending', retry_at=?, error=? WHERE id=?").run(Date.now() + 4000, String(error || 'Print failed').slice(0, 200), id);
  });
}
const batchStatus = b => db.prepare('SELECT kind,status,error,attempts FROM print_jobs WHERE batch=? ORDER BY id').all(String(b));

/* ---------- orders ---------- */
function calcTotals(subC, s) {
  const pct = Number(s.taxPercent) || 0; let tax = 0, total = subC;
  if (pct > 0) { if (s.taxInclusive) tax = Math.round(subC - subC / (1 + pct / 100)); else { tax = Math.round(subC * pct / 100); total = subC + tax; } }
  return { tax, total };
}
function createOrder(body) {
  if (!body || typeof body.draftId !== 'string' || body.draftId.length < 8 || body.draftId.length > 80) throw new ApiError(400, 'Invalid request.', { errors: ['Invalid request.'] });
  return tx(() => {
    const dup = db.prepare('SELECT json FROM orders WHERE draft_id=?').get(body.draftId);
    if (dup) return { order: JSON.parse(dup.json), duplicate: true };
    const menu = new Map(db.prepare('SELECT json FROM menu').all().map(r => { const m = JSON.parse(r.json); return [m.id, m]; }));
    const errors = [], lines = [], seen = new Set();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!items.length) errors.push('Add at least one item before confirming.');
    for (const it of items) {
      const m = menu.get(it && it.menuId); const qty = Number(it && it.qty);
      if (!m) { errors.push('An item in this order is no longer on the menu. Remove it and try again.'); continue; }
      if (m.available === false) { errors.push(`${m.name} is currently unavailable. Remove it and try again.`); continue; }
      if (seen.has(m.id)) { errors.push('Duplicate item in order.'); continue; } seen.add(m.id);
      if (!Number.isInteger(qty) || qty < 1 || qty > 99) { errors.push(`Quantity for ${m.name} must be between 1 and 99.`); continue; }
      const cents = toCents(m.price);
      if (!(cents > 0)) { errors.push(`${m.name} has no valid price. Fix it in Menu.`); continue; }
      lines.push({ menuId: m.id, name: m.name, category: m.category || '', qty, unitPrice: cents / 100, lineTotal: cents * qty / 100 });
    }
    if (!['Dine-in', 'Takeaway'].includes(body.type)) errors.push('Choose Dine-in or Takeaway.');
    const payMethod = body.payment || '';
    if (payMethod && !['Cash', 'Card', 'UPI'].includes(payMethod)) errors.push('Choose Cash, Card or UPI, or leave payment for later.');
    if (errors.length) throw new ApiError(400, errors[0], { errors });

    const s = getSettings(), c = gm('counters', { bill: 0, tokenDate: '', token: 0 });
    const now = new Date(), bdate = businessDate(now, s.dayStart, s.timezone);
    const maxBill = db.prepare('SELECT COALESCE(MAX(bill_seq),0) m FROM orders').get().m;
    let tok = c.token || 0;
    if (s.resetTokens) {
      if (c.tokenDate !== bdate) tok = 0;
      tok = Math.max(tok, db.prepare('SELECT COALESCE(MAX(token_seq),0) m FROM orders WHERE business_date=?').get(bdate).m);
    } else tok = Math.max(tok, db.prepare('SELECT COALESCE(MAX(token_seq),0) m FROM orders').get().m);
    const billSeq = Math.max(c.bill || 0, maxBill) + 1, tokenSeq = tok + 1;
    const subC = lines.reduce((a, l) => a + toCents(l.lineTotal), 0), t = calcTotals(subC, s);
    const subtotal = subC / 100;
    const order = {
      id: uid(), draftId: body.draftId, billSeq, billNo: 'BILL-' + pad(billSeq, 4), tokenSeq, token: pad(tokenSeq, 3),
      businessDate: bdate, createdAt: now.toISOString(), orderType: body.type,
      customer: String(body.customer || '').trim().slice(0, 60), notes: String(body.notes || '').trim().slice(0, 200),
      items: lines, subtotal, total: t.total / 100,
      tax: { name: s.taxName, percent: Number(s.taxPercent) || 0, inclusive: !!s.taxInclusive, amount: t.tax / 100, taxId: s.taxId },
      restaurant: { name: s.name, address: s.address, footer: s.footer, currency: s.currency },
      status: 'confirmed', payment: payMethod ? { status: 'Paid', method: payMethod, paidAt: now.toISOString(), reference: '' } : { status: 'Unpaid', method: '', paidAt: '', reference: '' },
      prints: { kot: 0, bill: 0 },
      audit: [{ at: now.toISOString(), action: 'Order confirmed', detail: '' }]
    };
    if (payMethod) order.audit.push({ at: now.toISOString(), action: 'Marked paid', detail: payMethod });
    let batch = null;
    if (s.printMode === 'agent' && s.autoPrint) { batch = uid(); enqueue(order.id, ['kot', 'customer'], false, batch); order.prints = { kot: 1, bill: 1 }; order.audit.push({ at: now.toISOString(), action: 'KOT and customer token sent to printer', detail: '' }); }
    db.prepare('INSERT INTO orders(id,draft_id,bill_seq,business_date,token_seq,json) VALUES(?,?,?,?,?,?)')
      .run(order.id, order.draftId, billSeq, bdate, tokenSeq, JSON.stringify(order));
    sm('counters', { bill: billSeq, tokenDate: bdate, token: tokenSeq });
    bump();
    return { order, batch, printMode: s.printMode, agent: agentInfo() };
  });
}
const loadOrder = id => { const r = db.prepare('SELECT json FROM orders WHERE id=?').get(id); if (!r) throw new ApiError(404, 'Order not found.'); return JSON.parse(r.json); };
const saveOrder = o => db.prepare('UPDATE orders SET json=? WHERE id=?').run(JSON.stringify(o), o.id);
const audit = (o, action, detail) => o.audit.push({ at: new Date().toISOString(), action, detail: detail || '' });
function mutateOrder(id, fn) { return tx(() => { const o = loadOrder(id); fn(o); saveOrder(o); bump(); return { order: o }; }); }

/* ---------- menu / settings / backup ---------- */
function cleanItem(b) {
  const name = String(b && b.name || '').trim().slice(0, 40), price = Number(b && b.price);
  if (!name) throw new ApiError(400, 'Enter an item name.');
  if (!isFinite(price) || toCents(price) <= 0) throw new ApiError(400, 'Enter a price greater than zero.');
  const image = String(b.image || '');
  if (image && (!image.startsWith('data:image/') || image.length > 400000)) throw new ApiError(400, 'Image is invalid or too large.');
  return { name, price: toCents(price) / 100, category: String(b.category || '').trim().slice(0, 24) || 'General', image, available: b.available !== false };
}
function cleanSettings(b) {
  const name = String(b && b.name || '').trim().slice(0, 40);
  if (!name) throw new ApiError(400, 'Enter a restaurant name.');
  const tz = String(b.timezone || '').trim();
  if (!validTz(tz)) throw new ApiError(400, 'Time zone must look like Asia/Kolkata.');
  const day = Number(b.dayStart), taxPct = Number(b.taxPercent || 0);
  if (!isFinite(taxPct) || taxPct < 0 || taxPct > 50) throw new ApiError(400, 'Tax percentage must be between 0 and 50.');
  return {
    name, currency: String(b.currency || '').trim().slice(0, 4) || '₹', address: String(b.address || '').trim().slice(0, 80), footer: String(b.footer || '').trim().slice(0, 80),
    paper: b.paper === '58' ? '58' : '80', dayStart: Number.isInteger(day) && day >= 0 && day < 24 ? day : 0,
    resetTokens: !!b.resetTokens, autoKot: !!b.autoKot, timezone: tz,
    taxName: String(b.taxName || 'GST').trim().slice(0, 12) || 'GST', taxPercent: taxPct, taxInclusive: b.taxInclusive !== false,
    taxId: String(b.taxId || '').trim().slice(0, 20), printMode: b.printMode === 'agent' ? 'agent' : 'browser', autoPrint: b.autoPrint !== false
  };
}
function restore(d) {
  if (!d || d.app !== 'cafe-pos' || !Array.isArray(d.menu) || !Array.isArray(d.orders) || !d.counters) throw new ApiError(400, 'That file is not a Café POS backup.');
  tx(() => {
    db.exec('DELETE FROM menu; DELETE FROM orders; DELETE FROM print_jobs;');
    d.menu.forEach((m, i) => db.prepare('INSERT INTO menu(id,pos,json) VALUES(?,?,?)').run(String(m.id), i, JSON.stringify(m)));
    d.orders.forEach(o => db.prepare('INSERT INTO orders(id,draft_id,bill_seq,business_date,token_seq,json) VALUES(?,?,?,?,?,?)')
      .run(String(o.id), String(o.draftId || o.id), o.billSeq, o.businessDate, o.tokenSeq, JSON.stringify(o)));
    sm('counters', { bill: d.counters.bill || 0, tokenDate: d.counters.tokenDate || '', token: d.counters.token || 0 });
    sm('settings', { ...DEFAULT_SETTINGS, ...(d.settings || {}) }); sm('seeded', true); sm('menu16', true); bump();
  });
}

/* ---------- http ---------- */
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
function authorized(req) {
  if (!PASSWORD) return true;
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const dec = Buffer.from(h.slice(6), 'base64').toString();
  return crypto.timingSafeEqual(sha(dec.slice(dec.indexOf(':') + 1)), sha(PASSWORD));
}
function readBody(req) {
  return new Promise((res, rej) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > 60e6) { rej(new ApiError(413, 'Too large.')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!n) return res({}); try { res(JSON.parse(Buffer.concat(chunks).toString())); } catch (e) { rej(new ApiError(400, 'Invalid JSON.')); } });
    req.on('error', rej);
  });
}
const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); };

async function route(req, res) {
  const url = new URL(req.url, 'http://x'); const p = url.pathname, m = req.method;
  if (p === '/healthz') return send(res, 200, { ok: true });
  if (!authorized(req)) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Cafe POS", charset="UTF-8"', 'Content-Type': 'text/plain' }); return res.end('Login required'); }
  if (!p.startsWith('/api/')) {
    if (m !== 'GET' && m !== 'HEAD') { res.writeHead(405); return res.end(); }
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    res.writeHead(404); return res.end('Not found');
  }
  let mt;
  if (p === '/api/state' && m === 'GET') {
    const rev = url.searchParams.get('rev');
    return send(res, 200, rev !== null && Number(rev) === gm('rev', 0) ? { unchanged: true, agent: agentInfo() } : state());
  }
  if (p === '/api/orders' && m === 'GET') return send(res, 200, { orders: queryOrders(Object.fromEntries(url.searchParams)) });
  if (p === '/api/report' && m === 'GET') {
    const d = url.searchParams.get('date') || ''; if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ApiError(400, 'Choose a date.');
    return send(res, 200, report(d));
  }
  if (p === '/api/backup' && m === 'GET') return send(res, 200, fullDump());
  if (p === '/api/print/status' && m === 'GET') return send(res, 200, { agent: agentInfo(), jobs: batchStatus(url.searchParams.get('batch') || '') });
  if (p === '/api/print/test' && m === 'POST') { const batch = uid(); tx(() => enqueue(null, ['test'], false, batch)); return send(res, 200, { batch, agent: agentInfo() }); }
  if (p === '/api/agent/claim' && m === 'POST') {
    const b = await readBody(req), a = b.agent || {};
    agentSeen = { at: Date.now(), id: String(a.id || '').slice(0, 40), printer: String(a.printer || '').slice(0, 80), paper: String(a.paper || ''), version: String(a.version || '') };
    const c = claimJob(); const st = getSettings();
    return send(res, 200, c ? { ...c, settings: { name: st.name } } : { none: true });
  }
  if ((mt = p.match(/^\/api\/agent\/jobs\/(\d+)\/result$/)) && m === 'POST') { const b = await readBody(req); jobResult(Number(mt[1]), !!b.ok, b.error); return send(res, 200, { ok: true }); }
  if (p === '/api/orders' && m === 'POST') { const r = createOrder(await readBody(req)); return send(res, 200, r); }
  if ((mt = p.match(/^\/api\/orders\/([\w-]+)\/(pay|cancel|print|reprint)$/)) && m === 'POST') {
    const b = await readBody(req), id = mt[1];
    if (mt[2] === 'pay') {
      if (!['Cash', 'Card', 'UPI'].includes(b.method)) throw new ApiError(400, 'Choose Cash, Card or UPI.');
      return send(res, 200, mutateOrder(id, o => {
        if (o.status !== 'confirmed') throw new ApiError(409, 'A cancelled order cannot be paid.');
        if (o.payment.status === 'Paid') throw new ApiError(409, 'Already paid.');
        const ref = String(b.reference || '').trim().slice(0, 40);
        o.payment = { status: 'Paid', method: b.method, paidAt: new Date().toISOString(), reference: ref }; audit(o, 'Marked paid', b.method + (ref ? ', ref ' + ref : ''));
      }));
    }
    if (mt[2] === 'cancel') {
      return send(res, 200, mutateOrder(id, o => {
        if (o.status !== 'confirmed') throw new ApiError(409, 'Order is already cancelled.');
        const reason = String(b.reason || '').trim().slice(0, 120);
        o.status = 'cancelled'; o.cancelledAt = new Date().toISOString(); o.cancelReason = reason; audit(o, 'Order cancelled', reason);
      }));
    }
    if (mt[2] === 'reprint') {
      const kinds = (Array.isArray(b.kinds) && b.kinds.length ? b.kinds : ['kot', 'customer']).filter(k => ['kot', 'customer'].includes(k));
      if (!kinds.length) throw new ApiError(400, 'Unknown ticket.');
      const batch = uid();
      const out = mutateOrder(id, o => {
        o.prints = o.prints || { kot: 0, bill: 0 };
        if (kinds.includes('kot')) o.prints.kot += 1; if (kinds.includes('customer')) o.prints.bill += 1;
        audit(o, 'Reprint sent to printer', kinds.map(k => k === 'kot' ? 'kitchen' : 'customer').join(' + '));
        enqueue(o.id, kinds, true, batch);
      });
      return send(res, 200, { ...out, batch, agent: agentInfo() });
    }
    if (!['kot', 'bill', 'both'].includes(b.kind)) throw new ApiError(400, 'Unknown ticket.');
    if (b.kind === 'both') return send(res, 200, mutateOrder(id, o => { o.prints = o.prints || { kot: 0, bill: 0 }; o.prints.kot += 1; o.prints.bill += 1; audit(o, 'Both tokens printed in browser'); }));
    return send(res, 200, mutateOrder(id, o => {
      o.prints = o.prints || { kot: 0, bill: 0 };
      const again = o.prints[b.kind] > 0; o.prints[b.kind] += 1;
      audit(o, (b.kind === 'kot' ? 'KOT ' : 'Bill ') + (again ? 'reprinted' : 'printed'));
    }));
  }
  if (p === '/api/menu' && m === 'POST') {
    const item = { id: uid(), ...cleanItem(await readBody(req)) };
    tx(() => { const n = db.prepare('SELECT COALESCE(MAX(pos),-1)+1 n FROM menu').get().n; db.prepare('INSERT INTO menu(id,pos,json) VALUES(?,?,?)').run(item.id, n, JSON.stringify(item)); bump(); });
    return send(res, 200, { item });
  }
  if ((mt = p.match(/^\/api\/menu\/([\w-]+)$/))) {
    if (m === 'PUT') {
      const clean = cleanItem(await readBody(req));
      return send(res, 200, tx(() => {
        if (!db.prepare('SELECT 1 FROM menu WHERE id=?').get(mt[1])) throw new ApiError(404, 'Item not found.');
        const item = { id: mt[1], ...clean }; db.prepare('UPDATE menu SET json=? WHERE id=?').run(JSON.stringify(item), mt[1]); bump(); return { item };
      }));
    }
    if (m === 'DELETE') { tx(() => { db.prepare('DELETE FROM menu WHERE id=?').run(mt[1]); bump(); }); return send(res, 200, { ok: true }); }
  }
  if (p === '/api/settings' && m === 'PUT') { const s = cleanSettings(await readBody(req)); tx(() => { sm('settings', s); bump(); }); return send(res, 200, { settings: s }); }
  if (p === '/api/backup' && m === 'POST') { restore(await readBody(req)); return send(res, 200, { ok: true }); }
  throw new ApiError(404, 'Not found.');
}

http.createServer((req, res) => {
  route(req, res).catch(e => {
    if (e instanceof ApiError) return send(res, e.status, { error: e.message, ...(e.extra || {}) });
    console.error(e); send(res, e && /UNIQUE/.test(e.message || '') ? 409 : 500, { error: 'Server error. Please try again.' });
  });
}).listen(PORT, '0.0.0.0', () => {
  console.log(`\nCafé POS running on port ${PORT}\n  This computer:  http://localhost:${PORT}`);
  Object.values(os.networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).forEach(i => console.log(`  Other devices:  http://${i.address}:${PORT}`));
  console.log(PASSWORD ? '  Login: any username + your POS_PASSWORD\n' : '\n  WARNING: no POS_PASSWORD set. Anyone who can reach this address can use the POS.\n');
});
