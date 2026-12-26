#!/usr/bin/env node
'use strict';
/*  Café POS print agent – zero dependencies, Node 22+.
    Runs on the computer the thermal printer is connected to. It asks the POS server (local or cloud)
    for print jobs and sends ESC/POS bytes to the printer. No browser dialog, no clicks.

      node print-agent.js setup     choose server + printer once (saved to agent-config.json)
      node print-agent.js test      print a test slip locally (no server needed)
      node print-agent.js list      show printers this computer can see
      node print-agent.js           run (leave it running; set it to start at login)              */
const fs = require('fs'), path = require('path'), os = require('os'), net = require('net'), readline = require('readline');
const { execFile } = require('child_process');
const VERSION = '2.0.0';
const CONFIG = process.env.AGENT_CONFIG || path.join(__dirname, 'agent-config.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

/* ---------- ESC/POS builder ---------- */
const ESC = 0x1b, GS = 0x1d;
const ascii = s => String(s ?? '').replace(/₹/g, 'Rs.').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e\n]/g, '?');
class Slip {
  constructor(cols) { this.cols = cols; this.b = []; this.raw(ESC, 0x40); }
  raw(...x) { this.b.push(...x); return this; }
  text(s) { this.b.push(...Buffer.from(ascii(s), 'latin1')); return this; }
  line(s = '') { return this.text(s).raw(0x0a); }
  align(n) { return this.raw(ESC, 0x61, n); }           // 0 left 1 center 2 right
  bold(on) { return this.raw(ESC, 0x45, on ? 1 : 0); }
  size(w, h) { return this.raw(GS, 0x21, ((w - 1) << 4) | (h - 1)); }
  rule(ch = '-') { return this.line(ch.repeat(this.cols)); }
  wrap(s, width) {
    const out = []; let cur = '';
    for (const w of ascii(s).split(/\s+/).filter(Boolean)) {
      if (!cur) cur = w; else if ((cur + ' ' + w).length <= width) cur += ' ' + w; else { out.push(cur); cur = w; }
      while (cur.length > width) { out.push(cur.slice(0, width)); cur = cur.slice(width); }
    }
    if (cur) out.push(cur); return out.length ? out : [''];
  }
  row(l, r, width = this.cols) { l = ascii(l); r = ascii(r); const gap = Math.max(1, width - l.length - r.length); return this.line(l + ' '.repeat(gap) + r); }
  cut() { return this.raw(0x0a, 0x0a, 0x0a, GS, 0x56, 0x42, 0x00); }
  bytes() { return Buffer.from(this.b); }
}
const money = (n, cur) => cur + Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = iso => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });

function kitchenSlip(o, cols, reprint) {
  const s = new Slip(cols);
  s.align(1).bold(true).line('KITCHEN TOKEN').bold(false).line(o.restaurant.name);
  if (o.status === 'cancelled') s.bold(true).line('*** CANCELLED - DO NOT PREPARE ***').bold(false);
  if (reprint) s.bold(true).line('** REPRINT **').bold(false);
  s.line().bold(true).size(5, 5).line(o.token).size(1, 1).bold(false).line('TOKEN');
  s.align(0).rule().line(when(o.createdAt));
  s.bold(true).size(1, 2).line('Type: ' + o.orderType.toUpperCase()).size(1, 1).bold(false).rule();
  for (const i of o.items) {
    const lead = i.qty + ' x ', lines = s.wrap(i.name, cols - lead.length);
    s.bold(true).size(1, 2).line(lead + lines[0]);
    for (const l of lines.slice(1)) s.line(' '.repeat(lead.length) + l);
    s.size(1, 1).bold(false);
  }
  if (o.notes) { s.rule(); s.bold(true).line('NOTES:'); for (const l of s.wrap(o.notes, cols)) s.size(1, 2).line(l); s.size(1, 1).bold(false); }
  s.rule().align(1).line('Order ' + o.billNo).cut();
  return s.bytes();
}
function customerSlip(o, cols, reprint) {
  const s = new Slip(cols), cur = o.restaurant.currency || 'Rs.';
  s.align(1).bold(true).size(1, 2).line(o.restaurant.name).size(1, 1).bold(false);
  if (o.restaurant.address) for (const l of s.wrap(o.restaurant.address, cols)) s.line(l);
  if (o.tax && o.tax.taxId) s.line((o.tax.name || 'Tax ID') + ': ' + o.tax.taxId);
  if (o.status === 'cancelled') s.bold(true).line('*** CANCELLED ***').bold(false);
  if (reprint) s.bold(true).line('** DUPLICATE COPY **').bold(false);
  s.line().line('YOUR TOKEN').bold(true).size(5, 5).line(o.token).size(1, 1).bold(false);
  s.align(0).rule().line(when(o.createdAt));
  s.row('Order ' + o.billNo, o.orderType);
  if (o.customer) s.line('Name: ' + o.customer);
  s.rule();
  for (const i of o.items) {
    const amt = money(i.lineTotal, cur), lead = i.qty + ' x ', width = cols - amt.length - 1, lines = s.wrap(i.name, width - lead.length);
    s.row(lead + lines[0], amt);
    for (const l of lines.slice(1)) s.line(' '.repeat(lead.length) + l);
  }
  s.rule();
  if (o.tax && o.tax.percent > 0) {
    if (o.tax.inclusive) s.row('Includes ' + o.tax.name + ' ' + o.tax.percent + '%', money(o.tax.amount, cur));
    else { s.row('Subtotal', money(o.subtotal, cur)); s.row(o.tax.name + ' ' + o.tax.percent + '%', money(o.tax.amount, cur)); }
  }
  s.bold(true).size(1, 2).row('TOTAL', money(o.total, cur)).size(1, 1).bold(false);
  const paid = o.payment && o.payment.status === 'Paid';
  s.bold(true).line(o.status === 'cancelled' ? 'Cancelled' : paid ? 'PAID - ' + o.payment.method : 'PAYMENT PENDING').bold(false);
  s.rule().align(1);
  for (const l of s.wrap(o.restaurant.footer || 'Thank you!', cols)) s.line(l);
  s.cut();
  return s.bytes();
}
function testSlip(name, cols, printerDesc) {
  const s = new Slip(cols);
  s.align(1).bold(true).size(2, 2).line('TEST PRINT').size(1, 1).bold(false).line(name || 'Cafe POS').line(new Date().toLocaleString());
  s.rule().align(0).line('Printer: ' + printerDesc).line('Width: ' + cols + ' characters');
  s.line('0123456789'.repeat(Math.ceil(cols / 10)).slice(0, cols)).line('Rs. 1,234.50  Cafe  Masala Maggie');
  s.align(1).bold(true).size(5, 5).line('042').size(1, 1).bold(false).line('If you can read this, setup is complete.').cut();
  return s.bytes();
}
const colsFor = paper => String(paper) === '58' ? 32 : 48;

/* ---------- sending raw bytes ---------- */
const run = (cmd, args, opts = {}) => new Promise((res, rej) => execFile(cmd, args, { timeout: 20000, windowsHide: true, ...opts }, (e, out, err) => e ? rej(new Error((err || e.message).toString().trim().slice(0, 300))) : res(out.toString())));
const PS_RAW = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
  public class DOCINFOA { [MarshalAs(UnmanagedType.LPStr)] public string pDocName; [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile; [MarshalAs(UnmanagedType.LPStr)] public string pDataType; }
  [DllImport("winspool.Drv", EntryPoint = "OpenPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true)] public static extern bool OpenPrinter(string n, out IntPtr h, IntPtr pd);
  [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true)] public static extern bool ClosePrinter(IntPtr h);
  [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterA", SetLastError = true, CharSet = CharSet.Ansi, ExactSpelling = true)] public static extern bool StartDocPrinter(IntPtr h, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);
  [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true)] public static extern bool EndDocPrinter(IntPtr h);
  [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true)] public static extern bool StartPagePrinter(IntPtr h);
  [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true)] public static extern bool EndPagePrinter(IntPtr h);
  [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true)] public static extern bool WritePrinter(IntPtr h, IntPtr p, int n, out int w);
  public static void Send(string printer, string file) {
    byte[] data = File.ReadAllBytes(file); IntPtr h;
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) throw new Exception("Cannot open printer '" + printer + "' (error " + Marshal.GetLastWin32Error() + ")");
    try {
      DOCINFOA di = new DOCINFOA(); di.pDocName = "Cafe POS token"; di.pDataType = "RAW";
      if (!StartDocPrinter(h, 1, di)) throw new Exception("StartDocPrinter failed (" + Marshal.GetLastWin32Error() + ")");
      try {
        StartPagePrinter(h); IntPtr p = Marshal.AllocCoTaskMem(data.Length);
        try { Marshal.Copy(data, 0, p, data.Length); int w; if (!WritePrinter(h, p, data.Length, out w) || w != data.Length) throw new Exception("WritePrinter failed (" + Marshal.GetLastWin32Error() + ")"); }
        finally { Marshal.FreeCoTaskMem(p); }
        EndPagePrinter(h);
      } finally { EndDocPrinter(h); }
    } finally { ClosePrinter(h); }
  }
}
"@
[RawPrinter]::Send($env:POS_PRINTER, $env:POS_FILE)
`;
async function sendRaw(printer, bytes) {
  const tmp = path.join(os.tmpdir(), 'cafe-pos-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.bin');
  try {
    if (printer.type === 'network') {
      await new Promise((res, rej) => {
        const sock = net.connect({ host: printer.host, port: printer.port || 9100 }, () => sock.end(bytes));
        sock.setTimeout(8000, () => { sock.destroy(); rej(new Error('Printer at ' + printer.host + ' did not respond')); });
        sock.on('error', rej); sock.on('close', e => { if (!e) res(); });
      });
    } else if (printer.type === 'file') {
      fs.appendFileSync(printer.path, bytes);
    } else if (process.platform === 'win32') {
      fs.writeFileSync(tmp, bytes);
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_RAW], { env: { ...process.env, POS_PRINTER: printer.name, POS_FILE: tmp } });
    } else {
      fs.writeFileSync(tmp, bytes);
      await run('lp', ['-d', printer.name, '-o', 'raw', tmp]);
    }
  } finally { try { fs.unlinkSync(tmp); } catch (e) {} }
}
async function listPrinters() {
  try {
    if (process.platform === 'win32') return (await run('powershell.exe', ['-NoProfile', '-Command', 'Get-Printer | Select-Object -ExpandProperty Name'])).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
    return (await run('lpstat', ['-e'])).split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  } catch (e) { return []; }
}
const describe = p => p ? (p.type === 'network' ? `network ${p.host}:${p.port || 9100}` : p.type === 'file' ? `device ${p.path}` : `system printer "${p.name}"`) : 'not set';

/* ---------- config ---------- */
const loadCfg = () => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch (e) { return null; } };
const saveCfg = c => fs.writeFileSync(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 });

async function setup() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q, d) => new Promise(r => rl.question(q + (d ? ` [${d}]` : '') + ': ', a => r(a.trim() || d || '')));
  const old = loadCfg() || {};
  console.log('\nCafé POS print agent setup\n');
  let server = (await ask('POS server address (e.g. https://pos.example.com or http://192.168.1.20:3000)', old.server || 'http://localhost:3000')).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(server)) server = 'https://' + server;
  const password = await ask('POS password (blank if none)', old.password || '');
  console.log('\nHow is the printer connected?\n  1) Installed on this computer (USB, Bluetooth or shared; recommended)\n  2) Network / Wi-Fi printer (IP address, port 9100)\n  3) Device or serial port path (e.g. /dev/usb/lp0, /dev/rfcomm0)');
  const kind = await ask('Choose 1, 2 or 3', '1');
  let printer;
  if (kind === '2') printer = { type: 'network', host: await ask('Printer IP address'), port: Number(await ask('Port', '9100')) };
  else if (kind === '3') printer = { type: 'file', path: await ask('Device path') };
  else {
    const list = await listPrinters();
    if (!list.length) console.log('\nNo printers found. Install the printer first (see README), or type its exact name below.');
    else { console.log('\nPrinters found:'); list.forEach((p, i) => console.log(`  ${i + 1}) ${p}`)); }
    const pick = await ask('Number or exact printer name', old.printer && old.printer.name || '');
    printer = { type: 'system', name: list[Number(pick) - 1] || pick };
  }
  const paper = (await ask('Paper width, 80 or 58 (mm)', old.paper || '80')) === '58' ? '58' : '80';
  rl.close();
  const cfg = { server, password, printer, paper, agentId: old.agentId || os.hostname() };
  saveCfg(cfg);
  console.log('\nSaved to ' + CONFIG + '. Printing a test slip…');
  try { await sendRaw(printer, testSlip('Setup test', colsFor(paper), describe(printer))); console.log('Sent. Check the printer. If nothing printed, see Troubleshooting in the README.'); }
  catch (e) { console.log('Test failed: ' + e.message); }
  console.log('\nStart the agent with:  node print-agent.js\n');
}

/* ---------- main loop ---------- */
async function api(cfg, p, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.password) headers.Authorization = 'Basic ' + Buffer.from('agent:' + cfg.password).toString('base64');
  const r = await fetch(cfg.server + p, { method: 'POST', headers, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw new Error('Wrong POS password (401). Run: node print-agent.js setup');
  if (!r.ok) throw new Error('Server answered ' + r.status);
  return r.json();
}
async function main() {
  const cfg = loadCfg();
  if (!cfg) { console.log('Not set up yet. Run:  node print-agent.js setup'); process.exit(1); }
  const cols = colsFor(cfg.paper), desc = describe(cfg.printer);
  log(`Café POS print agent ${VERSION} · server ${cfg.server} · ${desc} · ${cfg.paper} mm`);
  let fails = 0, wasOnline = true;
  for (;;) {
    try {
      const r = await api(cfg, '/api/agent/claim', { agent: { id: cfg.agentId, printer: desc, paper: cfg.paper, version: VERSION } });
      if (!wasOnline) { log('Reconnected to server'); wasOnline = true; } fails = 0;
      if (r.job) {
        const { job, order } = r;
        try {
          const bytes = job.kind === 'test' ? testSlip(r.settings && r.settings.name, cols, desc) : (job.kind === 'kot' ? kitchenSlip : customerSlip)(order, cols, job.reprint);
          await sendRaw(cfg.printer, bytes);
          await api(cfg, `/api/agent/jobs/${job.id}/result`, { ok: true });
          log(`Printed ${job.kind}${order ? ' · ' + order.billNo + ' · token ' + order.token : ''}`);
        } catch (e) {
          log(`Print failed (${job.kind}): ${e.message}`);
          await api(cfg, `/api/agent/jobs/${job.id}/result`, { ok: false, error: e.message }).catch(() => {});
        }
        continue;           // check for the next job immediately (kitchen slip then customer slip)
      }
    } catch (e) {
      if (wasOnline || fails % 30 === 0) log('Cannot reach server: ' + e.message + ' (retrying)');
      wasOnline = false; fails++;
      if (/401/.test(e.message)) process.exit(2);
      await sleep(Math.min(10000, 1000 * fails)); continue;
    }
    await sleep(1000);
  }
}

const cmd = process.argv[2] || 'run';
if (cmd === 'setup') setup();
else if (cmd === 'list') listPrinters().then(l => console.log(l.length ? l.join('\n') : 'No printers found.'));
else if (cmd === 'test') {
  const cfg = loadCfg(); if (!cfg) { console.log('Run setup first.'); process.exit(1); }
  sendRaw(cfg.printer, testSlip('Local test', colsFor(cfg.paper), describe(cfg.printer))).then(() => console.log('Test slip sent.'), e => { console.log('Failed: ' + e.message); process.exit(1); });
} else main();
module.exports = { kitchenSlip, customerSlip, testSlip, sendRaw };
