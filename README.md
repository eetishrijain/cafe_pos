# Café POS v2

Order screen, kitchen token + customer token printed with one click, order history, daily sales reports,
tax, payment tracking. One small Node.js server holds everything in a SQLite database; any phone, tablet or
laptop uses it in a browser.

```
 phones / tablets / laptops  --browser-->  POS server (cloud or café laptop)  <--polls--  Print agent (café laptop)  -->  thermal printer
```

Contents: `server.js` (backend) · `public/index.html` (app) · `print-agent/` (automatic printing) · `Dockerfile` + `fly.toml` (hosting)

Requirements: **Node.js 22.13 or newer** on the machine running the server and on the printer laptop (https://nodejs.org). No `npm install` is needed; there are no dependencies.

---------------------------------------------------------------------------------------------------

## 1. Run it locally first (2 minutes)

```
POS_PASSWORD=choose-a-password node server.js          # Mac / Linux
$env:POS_PASSWORD="choose-a-password"; node server.js  # Windows PowerShell
```
Open `http://localhost:3000` (any username, that password). Other devices on the same Wi-Fi: use the `http://192.168.x.x:3000`
address the server prints. Data is stored in `./data/pos.db`; hourly snapshots go to `./data/backups/`.

## 2. Put it online: GitHub + Fly.io (recommended)

Why Fly.io: it runs the Dockerfile as-is, gives a **persistent volume** (SQLite needs one), HTTPS and custom domains, and keeps a
machine awake 24/7. A 1-CPU machine plus a 1 GB volume costs roughly $2 to $4 a month (checked on fly.io/pricing in Dec 2026; confirm the current price).
Alternatives that also work: Railway (add a Volume mounted at `/data`), a small VPS (run the Docker image with `-v pos_data:/data`).
Render works only on a paid instance with a Disk. **Do not use any host without a persistent disk: the database would be wiped on every deploy.**
Never run more than one machine: SQLite is a single-writer database.

### 2a. Push the code to GitHub
```
cd cafe-pos-server
git init && git add . && git commit -m "Cafe POS v2"
# with the GitHub CLI (https://cli.github.com):
gh repo create cafe-pos --private --source=. --push
# or create an empty PRIVATE repo on github.com, then:
git remote add origin https://github.com/YOUR-NAME/cafe-pos.git && git branch -M main && git push -u origin main
```
Keep the repository private. `.gitignore` already excludes databases and the agent password file; secrets never go in the repo.

### 2b. Deploy on Fly.io
```
# install flyctl: https://fly.io/docs/flyctl/install/     then:
fly auth signup            # or: fly auth login
cd cafe-pos-server
# edit fly.toml: set a unique app name (first line) and the region nearest to you (bom = Mumbai)
fly launch --no-deploy --copy-config --name YOUR-APP-NAME
fly volumes create pos_data --size 1 --region bom --yes
fly secrets set POS_PASSWORD='a-long-password-you-will-remember'
fly deploy --ha=false
fly status                 # exactly 1 machine
```
Your app is live at `https://YOUR-APP-NAME.fly.dev` (HTTPS is automatic). Log in with any username and the password.
To update later: `git pull` (or edit), then `fly deploy --ha=false`. Orders, menu and numbering live on the volume and survive deploys and restarts.

### 2c. Your own web address (e.g. pos.yourcafe.com)
```
fly certs add pos.yourcafe.com
fly certs show pos.yourcafe.com        # shows the DNS record to add
```
At your domain registrar add a **CNAME**: name `pos`, value `YOUR-APP-NAME.fly.dev` (Fly shows the exact record). HTTPS certificate is issued automatically within minutes.

### 2d. Backups (do this)
- The server snapshots the database hourly to the volume (last ~week kept). Fly also takes automatic daily volume snapshots (`fly volumes snapshots list`).
- Settings > **Download backup** saves a full JSON copy (every order) to the device. Do this weekly.
- To restore: Settings > Restore from backup.

## 3. Automatic printing (no print dialog)

### Why a print agent is needed
A web page cannot silently send data to a printer: browsers always show the print dialog, on purpose, for security.
The reliable fix is a tiny program on the laptop the printer is plugged into. It asks the POS server "anything to print?"
every second (outbound connection only, so it works behind home or café routers with a cloud server too) and sends ESC/POS
commands straight to the printer. Orders can come from any phone or tablet; the agent prints them.

(WebUSB/WebSerial was not used: it is Chrome-only, needs a permission prompt per device and per session, and cannot print for orders placed on other devices.)

### One-time setup on the printer laptop
1. Install Node.js 22.13+ and connect the thermal printer (USB / Bluetooth / network). Copy the `print-agent` folder to the laptop.
2. **Windows:** install the printer so it appears in Settings > Printers. The manufacturer driver or "Generic / Text Only" both work, because the agent sends raw data.
   **Mac/Linux:** add the printer in CUPS with a "Generic" or "Raw" driver (`lpstat -e` must list it).
   **Network printers:** note its IP address (usually printed by holding the FEED button while powering on); port 9100.
3. In a terminal inside the `print-agent` folder run `node print-agent.js setup`. It asks for:
   server address (`https://pos.yourcafe.com` or `http://192.168.1.20:3000`) and the POS password, lists the printers it finds, you pick yours, choose 80 or 58 mm. It prints a test slip right away and saves everything in `agent-config.json`. You never repeat this.
4. Start it: `node print-agent.js` (leave the window open), or better use `start-agent.bat` (Windows) / `start-agent.sh` (Mac, Linux), which restart it if it stops.
5. Make it start with the laptop: Windows: Win+R, type `shell:startup`, put a shortcut to `start-agent.bat` there.
   Mac: System Settings > General > Login Items, add `start-agent.sh`. Linux: add it to your desktop's autostart or a systemd user service.
6. In the POS: **Settings > Printing > How tokens are printed = Print agent**, and tick "Print both tokens automatically". Save. The header shows **Printer ready** when the agent is connected. Use **Send test slip to printer agent** to verify.

After that: tap **Confirm order & print tokens** on any device and the kitchen slip prints first, then the customer slip, no dialogs.
If the printer is off or the agent is stopped the order is still saved; the dialog shows what failed and **Reprint both tokens** is one tap (jobs older than 10 minutes are not auto-printed, so the kitchen never gets stale tickets).
Plugging the printer back in or restarting the laptop needs nothing else: the agent opens the printer fresh for every slip and reconnects to the server by itself.

### Option B: no agent, one laptop only (Chrome kiosk printing)
Set the thermal printer as the Windows default printer, then start Chrome with the flag `--kiosk-printing`
(for example a shortcut: `chrome.exe --kiosk-printing --app=https://pos.yourcafe.com`). The browser then prints without asking. In the POS keep
**Print mode = Browser**. Both slips go as one print job (two pages); in the printer's Preferences enable "cut after each page/document".
This only works on that laptop, not for orders placed from phones, which is why the agent is the recommended setup.

### Manual fallback
Order dialog > **Print in browser (manual)**, or Settings > Test in browser. Pick the printer in the dialog as before.

### Paper width
80 mm = 48 characters per line, 58 mm = 32. Set it in the agent setup (and in Settings > Thermal paper width for browser printing).
The ₹ sign is printed as "Rs." on slips because thermal printers have no rupee glyph.

### Troubleshooting
- *Header says "Printer agent offline"*: the agent isn't running or can't reach the server. Look at its window for the reason (wrong password, no internet).
- *Nothing prints but agent says printed*: wrong printer picked, or a Windows driver that does not accept RAW data. Re-run setup, try the manufacturer's driver, or use the network option.
- *Gibberish characters*: the printer is not ESC/POS compatible (rare). Most 58/80 mm POS printers are.
- *Slips not cut*: the printer has no cutter, or the cutter is disabled in its settings.
- *Windows "running scripts is disabled"*: the agent runs PowerShell with `-ExecutionPolicy Bypass` per call; if your organisation blocks that, use the network-printer option.

## 4. Daily use and business rules
- One click confirms: the server assigns **one** order number (`BILL-0001`...) and **one** token (`001`... resets each business day, optional) inside a single database transaction. Duplicate numbers are impossible (database unique constraints), and a double-tap cannot create two orders.
- Both slips come from the same saved order. Reprints never create numbers and are marked REPRINT / DUPLICATE COPY.
- Orders are never deleted or edited. Only payment status, cancellation and print counts change, each recorded in the order's activity log. Cancelled orders keep their numbers.
- Each order stores item names, prices, tax rate and tax amount **as they were**; menu or tax changes only affect new orders.
- Reports > Daily sales report: orders, gross, tax, net, cancellations, payments by method, items sold, with CSV export.
- Tax (Settings > Tax): name, rate, prices include/exclude tax, GSTIN printed on the customer token. The app stores per-order tax records and
  sequential order numbers, but whether this satisfies GST invoicing rules for your business (invoice format, HSN codes, B2B invoices) is something to confirm with your accountant.

## 5. Configuration (environment variables)
`POS_PASSWORD` login password (set it whenever the server is reachable from the internet) · `DATA_DIR` database folder (`/data` on Fly) · `POS_TZ` default time zone · `PORT`.
