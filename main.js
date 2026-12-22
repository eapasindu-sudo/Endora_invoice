'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const { Store, totals } = require('./src/store');
const { invoiceHtml } = require('./src/invoice-html');
const { backupNow } = require('./src/backup');

let win, store, pdfDir, licence;
const isMac = process.platform === 'darwin';

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

// The company logo chosen in Settings (copied into the app's data folder).
function logoDataUrl() {
  const f = store && store.all().settings.logo;
  if (!f) return '';
  try {
    const ext = path.extname(f).slice(1).toLowerCase();
    const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'svg' ? 'image/svg+xml' : ext === 'webp' ? 'image/webp' : 'image/png';
    return 'data:' + mime + ';base64,' + fs.readFileSync(path.join(store.dir, f)).toString('base64');
  } catch (e) { return ''; }
}

// Put the PDF file on the clipboard so it can be pasted straight into the chat (⌘V / Ctrl+V).
// Uses the system's own file-copy so WhatsApp sees a real file (the old raw clipboard formats were ignored).
const { execFile } = require('child_process');
function copyFileToClipboard(file) {
  return new Promise((resolve) => {
    const done = (err) => resolve(!err);
    try {
      if (isMac) {
        execFile('osascript', ['-e', 'on run argv', '-e', 'set the clipboard to (POSIX file (item 1 of argv))', '-e', 'end run', file], { timeout: 8000 }, done);
        return;
      }
      if (process.platform === 'win32') {
        execFile('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', 'Set-Clipboard -LiteralPath $env:EWF_FILE'], { timeout: 10000, windowsHide: true, env: Object.assign({}, process.env, { EWF_FILE: file }) }, done);
        return;
      }
    } catch (e) {}
    resolve(false);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 1000, minHeight: 640, backgroundColor: '#14100d', title: 'Endora Invoice',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

// ---------- PDF ----------
async function makePdf(id) {
  const inv = store.all().invoices.find((x) => x.id === id);
  if (!inv) throw new Error('Invoice not found');
  const html = invoiceHtml(inv, store.all().settings, logoDataUrl());
  const tmp = path.join(app.getPath('temp'), 'endora-invoice-' + inv.id + '.html');
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await w.loadFile(tmp);
  const pdf = await w.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { top: 0, bottom: 0, left: 0, right: 0 } });
  w.destroy();
  fs.mkdirSync(pdfDir, { recursive: true });
  const name = (inv.no + ' ' + (inv.client.name || '') + (inv.client.partner ? ' & ' + inv.client.partner : '')).replace(/[\\/:*?"<>|]/g, '').trim() + '.pdf';
  const file = path.join(pdfDir, name);
  fs.writeFileSync(file, pdf);
  return file;
}

// ---------- Backups ----------
function runBackup(force) {
  const s = store.all().settings;
  if (!s.backupDirs || !s.backupDirs.length) return [];
  if (!force && s.lastBackup && Date.now() - Date.parse(s.lastBackup) < 20 * 3600 * 1000) return [];
  const r = backupNow(store.file, pdfDir, s.backupDirs, s.backupKeep);
  if (r.some((x) => x.ok)) store.setSettings({ lastBackup: new Date().toISOString() });
  if (win) win.webContents.send('backup-done', r);
  return r;
}

// ---------- Email ----------
async function sendEmail(id) {
  const s = store.all().settings, inv = store.all().invoices.find((x) => x.id === id);
  if (!inv.client.email) throw new Error('This client has no email address.');
  if (!s.smtp.user || !s.smtp.pass) throw new Error('Add your Gmail address and app password in Settings first.');
  const nodemailer = require('nodemailer');
  const file = await makePdf(id);
  const t = totals(inv);
  const tr = nodemailer.createTransport({ host: s.smtp.host, port: Number(s.smtp.port), secure: !!s.smtp.secure, auth: { user: s.smtp.user, pass: s.smtp.pass } });
  await tr.sendMail({
    from: s.smtp.from || `"${s.company.name}" <${s.smtp.user}>`, to: inv.client.email,
    subject: `Invoice ${inv.no} | ${s.company.name}`,
    text: `Dear ${inv.client.name},\n\nPlease find your invoice ${inv.no} attached.\nBalance due: ${s.currency} ${t.due.toLocaleString('en-US')}\n\nBank: ${s.bank.bank} (${s.bank.branch}) – ${s.bank.accName} – ${s.bank.accNo}\n\nThank you!\n${s.company.name}\n${s.company.phone}`,
    attachments: [{ filename: path.basename(file), path: file }],
  });
  return true;
}

// ---------- WhatsApp ----------
// Opens the WhatsApp app (or WhatsApp Web) straight on the client's chat with the message typed in,
// and puts the invoice PDF on the clipboard: paste it into the chat with ⌘V (Mac) / Ctrl+V (Windows).
function waNumber(raw, country) {
  let ph = String(raw || '').replace(/\D/g, '');
  const cc = String(country || '94').replace(/\D/g, '');
  if (ph.startsWith('00')) ph = ph.slice(2);
  else if (ph.startsWith('0')) ph = cc + ph.slice(1);
  else if (ph.length <= 9) ph = cc + ph;
  return ph;
}
async function whatsapp(id) {
  const s = store.all().settings, inv = store.all().invoices.find((x) => x.id === id);
  const ph = waNumber(inv.client.phone, (s.wa || {}).country);
  if (ph.length < 9) throw new Error('This client has no phone number.');
  const file = await makePdf(id);
  const t = totals(inv), cur = s.currency || 'LKR', c = s.company, b = s.bank;
  const lines = [`Hi ${inv.client.name},`, '', `Your invoice ${inv.no}${c.name ? ' from ' + c.name : ''} is attached.`, `Total: ${cur} ${t.total.toLocaleString('en-US')}`, `Balance due: ${cur} ${t.due.toLocaleString('en-US')}`];
  if (b.accNo) lines.push('', `${b.bank}${b.branch ? ' (' + b.branch + ')' : ''} – ${b.accName} – ${b.accNo}`, 'After paying, please send a photo of the bank slip here.');
  lines.push('', 'Thank you!');
  const msg = encodeURIComponent(lines.join('\n'));
  const pasted = await copyFileToClipboard(file);
  if (!pasted) shell.showItemInFolder(file);
  const useApp = (s.wa || {}).app !== 'web';
  if (useApp) {
    try { await shell.openExternal(`whatsapp://send?phone=${ph}&text=${msg}`); return { file, pasted, app: true }; } catch (e) { /* app not installed: fall back to the web */ }
  }
  await shell.openExternal(`https://web.whatsapp.com/send?phone=${ph}&text=${msg}`);
  return { file, pasted, app: false };
}

// ---------- Updates ----------
function setupUpdates() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try { autoUpdater = require('electron-updater').autoUpdater; } catch (e) { return; }
  // Mac builds are not code-signed, so macOS will not let them replace themselves: show a download link instead.
  autoUpdater.autoDownload = !isMac;
  autoUpdater.on('update-available', (i) => win && win.webContents.send('update', { state: isMac ? 'mac' : 'downloading', version: i.version }));
  autoUpdater.on('update-downloaded', (i) => win && win.webContents.send('update', { state: 'ready', version: i.version }));
  autoUpdater.on('error', () => {});
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, 4 * 3600 * 1000);
  ipcMain.handle('update-install', () => autoUpdater.quitAndInstall());
}

app.whenReady().then(() => {
  store = new Store(app.getPath('userData'));
  pdfDir = path.join(app.getPath('documents'), 'Endora Invoices');

  const { Licence } = require('./src/licence');
  licence = new Licence(app.getPath('userData'), 'invoice');
  ipcMain.handle('licence-status', () => licence.refresh());
  ipcMain.handle('licence-activate', async (e, key) => { try { return await licence.activate(key); } catch (err) { return { state: 'error', ok: false, message: err.message }; } });
  ipcMain.handle('licence-remove', () => licence.remove());
  setInterval(() => licence.refresh().then((s) => { if (win && !win.isDestroyed()) win.webContents.send('licence', s); }), 6 * 3600 * 1000);

  ipcMain.handle('db', () => store.all());
  ipcMain.handle('version', () => app.getVersion());
  ipcMain.handle('settings', (e, s) => store.setSettings(s));
  ipcMain.handle('upsert', (e, kind, item) => store.upsert(kind, item));
  ipcMain.handle('remove', (e, kind, id) => store.remove(kind, id));
  ipcMain.handle('invoice-from-booking', (e, id) => store.invoiceFromBooking(id));
  ipcMain.handle('replace-packages', (e, list) => store.replacePackages(list));
  ipcMain.handle('load-samples', () => store.loadSamplePackages());
  ipcMain.handle('import-pdf', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose your price list PDF', properties: ['openFile'], filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
    try { return await require('./src/pdf-import').importPdf(r.filePaths[0]); } catch (e) { return { ok: false, error: 'Could not read this PDF: ' + e.message }; }
  });
  ipcMain.handle('logo-url', () => logoDataUrl());
  ipcMain.handle('pick-logo', async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Logo', extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp'] }], properties: ['openFile'] });
    if (r.canceled) return '';
    const name = 'logo' + path.extname(r.filePaths[0]).toLowerCase();
    for (const f of fs.readdirSync(store.dir)) if (/^logo\./.test(f)) fs.unlinkSync(path.join(store.dir, f));
    fs.copyFileSync(r.filePaths[0], path.join(store.dir, name));
    store.setSettings({ logo: name });
    return logoDataUrl();
  });
  ipcMain.handle('pdf', async (e, id) => { const f = await makePdf(id); shell.openPath(f); return f; });
  ipcMain.handle('print', async (e, id) => {
    const inv = store.all().invoices.find((x) => x.id === id);
    const tmp = path.join(app.getPath('temp'), 'endora-print-' + id + '.html');
    fs.writeFileSync(tmp, invoiceHtml(inv, store.all().settings, logoDataUrl()));
    const w = new BrowserWindow({ show: false }); await w.loadFile(tmp);
    w.webContents.print({ printBackground: true }, () => w.destroy());
  });
  ipcMain.handle('email', (e, id) => sendEmail(id));
  ipcMain.handle('whatsapp', (e, id) => whatsapp(id));
  ipcMain.handle('open-pdf-folder', () => { fs.mkdirSync(pdfDir, { recursive: true }); shell.openPath(pdfDir); });
  ipcMain.handle('pick-folder', async () => { const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] }); return r.canceled ? '' : r.filePaths[0]; });
  ipcMain.handle('backup-now', () => runBackup(true));
  ipcMain.handle('restore', async () => {
    const r = await dialog.showOpenDialog(win, { filters: [{ name: 'Endora Invoice backup', extensions: ['json'] }], properties: ['openFile'] });
    if (r.canceled) return false;
    const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
    if (!data.settings || !Array.isArray(data.invoices)) throw new Error('This is not an Endora Invoice backup file.');
    fs.copyFileSync(store.file, store.file + '.before-restore');
    store.db = data; store.save();
    return true;
  });
  ipcMain.handle('open-url', (e, u) => shell.openExternal(u));

  createWindow();
  setupUpdates();
  setTimeout(() => runBackup(false), 15000);
  setInterval(() => runBackup(false), 3600 * 1000);
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', () => { try { runBackup(false); } catch (e) {} });
app.on('window-all-closed', () => { if (!isMac) app.quit(); });
