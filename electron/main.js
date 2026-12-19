'use strict';
// Домофон для Windows: оболочка вокруг сервера. Окно панели, трей, папка данных, туннель, резервные копии.

const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, clipboard, session } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');

const cfgLib = require('./config');
const backup = require('./backup');
const { ServerProc } = require('./server-proc');
const { Tunnel, findBinary } = require('./tunnel');

const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'build-resources', 'icon.png');
const SHELL_PAGE = path.join(__dirname, 'ui', 'shell.html');

// ——— состояние ———
const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || (app.isPackaged ? path.dirname(process.execPath) : null);
let bootFiles = [];
let dataDir = null;
let cfg = null;
let win = null;
let tray = null;
let view = { view: 'load', text: 'Запускаю…' };
let quitting = false;
let panelOrigin = '';
let serverInfo = null;
let backupTimer = null;
let backupFirst = null;
let boundsTimer = null;
let firstShown = false;

const server = new ServerProc({ serverPath: path.join(ROOT, 'server.js'), logFile: '' });
const tunnel = new Tunnel();

// ——— одна копия программы ———
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}
app.on('second-instance', () => showWindow());

// ——— утилиты ———
const send = (ch, data) => {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(ch, data);
};
const setView = (v) => {
  view = v;
  send('server:status', v);
  if (v.view === 'error' || v.view === 'setup') showWindow();
};
const baseUrl = () => `${serverInfo && serverInfo.https === false ? 'http' : (cfg && cfg.httpsMode === 'off' ? 'http' : 'https')}://localhost:${cfg ? cfg.port : 3000}`;
const panelUrl = () => `${baseUrl()}/admin`;

function trusted(e) {
  const u = (e.senderFrame && e.senderFrame.url) || '';
  if (u.startsWith('file://') && decodeURIComponent(u).replace(/\\/g, '/').includes('/electron/ui/')) return true;
  return !!panelOrigin && u.startsWith(panelOrigin + '/');
}
function handle(ch, fn) {
  ipcMain.handle(ch, async (e, ...a) => {
    try {
      if (!trusted(e)) return { ok: false, error: 'Недоступно' };
      return await fn(e, ...a);
    } catch (err) { return { ok: false, error: err.message }; }
  });
}

function freePort(start) {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      if (p > 65000) return resolve(0);
      const s = net.createServer();
      s.once('error', () => tryPort(p + 1));
      s.once('listening', () => s.close(() => resolve(p)));
      s.listen(p, '0.0.0.0');
    };
    tryPort(Math.max(1024, start));
  });
}

// ——— окно ———
function createWindow() {
  const w = cfg ? cfg.window : cfgLib.DEFAULTS.window;
  win = new BrowserWindow({
    width: w.width, height: w.height,
    x: w.x == null ? undefined : w.x, y: w.y == null ? undefined : w.y,
    minWidth: 900, minHeight: 620,
    show: false,
    backgroundColor: '#12151f',
    title: 'Домофон',
    icon: fs.existsSync(ICON) ? ICON : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      spellcheck: false
    }
  });
  win.removeMenu();
  if (w.maximized) win.maximize();

  win.once('ready-to-show', () => {
    const hidden = cfg && cfg.startHidden && cfg.minimizeToTray;
    if (!hidden) { firstShown = true; win.show(); }
  });
  win.on('close', (e) => {
    saveBounds();
    if (!quitting && cfg && cfg.minimizeToTray && tray) { e.preventDefault(); win.hide(); }
  });
  win.on('resize', queueBounds);
  win.on('move', queueBounds);
  win.on('closed', () => { win = null; });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file://') || (panelOrigin && url.startsWith(panelOrigin + '/'))) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  win.webContents.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown') return;
    if (i.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (i.key === 'F5' || (i.control && i.key.toLowerCase() === 'r')) { win.webContents.reload(); e.preventDefault(); }
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (isMain && code !== -3 && url.startsWith('http')) {
      // сервер ещё не готов или перезапускается: повторим
      setTimeout(() => { if (win && !win.isDestroyed() && server.status === 'running') win.loadURL(panelUrl()); }, 1500);
    }
  });
  loadShell();
}

function loadShell() {
  if (win && !win.isDestroyed()) win.loadFile(SHELL_PAGE);
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  firstShown = true;
  win.show();
  win.focus();
}

function queueBounds() {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(saveBounds, 700);
}
function saveBounds() {
  if (!win || win.isDestroyed() || !cfg || !dataDir || win.isMinimized() || win.isFullScreen()) return;
  const max = win.isMaximized();
  const b = max ? null : win.getBounds();
  const next = { ...cfg.window, maximized: max };
  if (b) Object.assign(next, { width: b.width, height: b.height, x: b.x, y: b.y });
  cfg.window = next;
  try { cfgLib.saveConfig(dataDir, cfg); } catch { /* диск недоступен */ }
}

// ——— трей ———
function buildTray() {
  if (tray) return;
  try {
    const img = fs.existsSync(ICON) ? nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }) : nativeImage.createEmpty();
    tray = new Tray(img);
    tray.setToolTip('Домофон');
    tray.on('click', showWindow);
    refreshTray();
  } catch { tray = null; }
}
function refreshTray() {
  if (!tray) return;
  const t = tunnel.snapshot();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Открыть панель', click: showWindow },
    { type: 'separator' },
    { label: `Адрес киоска: ${baseUrl()}`, click: () => clipboard.writeText(baseUrl()) },
    ...(t.url ? [{ label: `Публичный адрес: ${t.url}`, click: () => clipboard.writeText(t.url) }] : []),
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() }
  ]));
}

// ——— запуск сервера ———
function binDirs() {
  return [exeDir && path.join(exeDir, 'bin'), dataDir && path.join(dataDir, 'bin'), process.resourcesPath && path.join(process.resourcesPath, 'bin')].filter(Boolean);
}

function applyAutostart() {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!cfg.autostart,
      // у портативной версии нужен путь самого exe, а не временной распаковки
      path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
    });
  } catch { /* не Windows или нет прав */ }
}

function describe(e) {
  const err = e || {};
  if (err.code === 'EADDRINUSE') return { title: `Порт ${cfg.port} занят`, message: 'Его использует другая программа или вторая копия домофона. Закройте её или возьмите свободный порт.', canPort: true };
  if (err.code === 'EACCES') return { title: 'Нет доступа к порту', message: err.message || '', canPort: true };
  return { title: 'Не удалось запустить сервер', message: err.message || String(err) };
}

let gen = 0; // номер запуска: результаты устаревших запусков игнорируются
async function launch() {
  const my = ++gen;
  setView({ view: 'load', text: 'Запускаю сервер…' });
  try {
    cfg = cfgLib.loadConfig(dataDir);
    if (!cfg.adminPassword) {
      cfg.adminPassword = cfgLib.generatePassword();
      cfgLib.saveConfig(dataDir, cfg);
    }
    server.logFile = path.join(dataDir, 'logs', 'server.log');
    applyAutostart();
    let info;
    try {
      info = await server.start(cfgLib.buildEnv(cfg, dataDir));
    } catch (e) {
      if (my !== gen) return;
      serverInfo = null;
      return setView({ view: 'error', ...describe(e) });
    }
    if (my !== gen) return;
    serverInfo = info;
    onReady();
  } catch (e) {
    if (my === gen) setView({ view: 'error', title: 'Не удалось запустить', message: `${e.message}\n\nПроверьте, что папка данных доступна для записи:\n${dataDir}` });
  }
}

function onReady() {
  panelOrigin = baseUrl();
  buildTray();
  if (win && !win.isVisible() && !(cfg.startHidden && cfg.minimizeToTray && !firstShown)) showWindow();
  if (win) win.loadURL(panelUrl());
  scheduleBackups();
  if (cfg.tunnelAuto) startTunnel();
  refreshTray();
}

function startTunnel() {
  const bin = findBinary(binDirs());
  tunnel.start(bin, baseUrl(), { insecure: cfg.httpsMode !== 'off' });
}

tunnel.on('change', (t) => {
  // Серверу сообщаем адрес, чтобы QR и ссылки NFC вели на настоящий https
  server.send({ type: 'public-url', url: t.state === 'on' ? t.url : '' });
  send('tunnel:change', t);
  refreshTray();
});
server.on('ready', (info) => {
  serverInfo = info;
  const t = tunnel.snapshot();
  if (t.state === 'on') server.send({ type: 'public-url', url: t.url }); // после перезапуска сервера
});
server.on('status', (s) => send('app:notice', { kind: 'server', status: s }));
server.on('failed', (e) => { setView({ view: 'error', title: 'Сервер остановлен', message: e.message }); loadShell(); });

// ——— резервные копии ———
function runAutoBackup() {
  if (!cfg || !dataDir || !cfg.backupAuto || server.status !== 'running') return;
  try {
    if (!backup.hasToday(dataDir)) {
      server.send({ type: 'flush' });
      setTimeout(() => {
        try { if (backup.create(dataDir).ok) backup.prune(dataDir, cfg.backupKeep); } catch { /* диск */ }
      }, 600);
    }
  } catch { /* диск */ }
}
function scheduleBackups() {
  clearInterval(backupTimer);
  clearTimeout(backupFirst);
  backupFirst = setTimeout(runAutoBackup, 5000);
  backupTimer = setInterval(runAutoBackup, 6 * 3600 * 1000);
}

// ——— мастер первого запуска ———
function startSetup() {
  dataDir = null;
  cfg = null;
  setView({ view: 'setup' });
}

async function resolveDataDir() {
  bootFiles = cfgLib.bootCandidates(exeDir, app.getPath('userData'));
  const boot = cfgLib.readBootstrap(bootFiles);
  if (!boot) return startSetup();
  dataDir = boot.dataDir;
  try { fs.mkdirSync(dataDir, { recursive: true }); } catch { /* проверим ниже */ }
  if (!cfgLib.isWritableDir(dataDir)) {
    return setView({ view: 'error', title: 'Папка данных недоступна', message: `Не удаётся открыть для записи:\n${dataDir}\n\nВозможно, диск отключён. Подключите его и повторите или выберите другую папку.` });
  }
  launch();
}

handle('setup:suggest', () => cfgLib.suggestDirs(exeDir, app.getPath('documents')));
handle('setup:inspect', (_e, dir) => (typeof dir === 'string' && path.isAbsolute(dir) ? cfgLib.inspectDir(dir) : { exists: false, writable: false, hasConfig: false, hasDb: false, empty: true }));
handle('setup:password', () => cfgLib.generatePassword());
handle('setup:pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Папка данных домофона', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? '' : r.filePaths[0];
});
handle('setup:finish', async (_e, { dir, password } = {}) => {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, error: 'Укажите полный путь к папке' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, error: `Не удалось создать папку: ${e.message}` }; }
  if (!cfgLib.isWritableDir(dir)) return { ok: false, error: 'В эту папку нельзя записывать' };
  const existing = fs.existsSync(path.join(dir, cfgLib.CONFIG_NAME));
  if (!existing) {
    const { clean, errors } = cfgLib.validate({ adminPassword: password }, cfgLib.DEFAULTS);
    if (errors.adminPassword) return { ok: false, error: errors.adminPassword };
    cfgLib.saveConfig(dir, { ...cfgLib.DEFAULTS, ...clean });
  }
  try { cfgLib.writeBootstrap(bootFiles, dir); } catch (e) { return { ok: false, error: `Не удалось запомнить выбор: ${e.message}` }; }
  dataDir = dir;
  launch();
  return { ok: true };
});

handle('shell:state', () => view);
handle('shell:logs', () => server.tail(40));
handle('shell:quit', () => { app.quit(); return true; });
handle('shell:changeDir', () => { startSetup(); return true; });
handle('shell:retry', async (_e, opts = {}) => {
  if (!dataDir) return startSetup();
  if (opts.freePort) {
    const c = cfgLib.loadConfig(dataDir);
    const p = await freePort(c.port + 2);
    if (p) { c.port = p; cfgLib.saveConfig(dataDir, c); }
  }
  gen++;
  await server.stop();
  launch();
  return true;
});

// ——— настройки из панели ———
function snapshot() {
  return {
    ok: true,
    config: cfg,
    dataDir,
    exeDir,
    version: app.getVersion(),
    portable: !!process.env.PORTABLE_EXECUTABLE_DIR,
    status: server.status,
    info: serverInfo,
    tunnel: tunnel.snapshot(),
    hasTunnelBinary: !!findBinary(binDirs()),
    backups: backup.list(dataDir).map((b) => ({ name: b.name, size: b.size, time: b.time, auto: b.auto })),
    autostart: (() => { try { return app.getLoginItemSettings().openAtLogin; } catch { return false; } })()
  };
}

handle('app:get', () => snapshot());
handle('app:credentials', () => ({ ok: true, password: cfg ? cfg.adminPassword : '' }));

handle('app:save', async (_e, patch) => {
  const before = cfg;
  const { clean, errors } = cfgLib.validate(patch || {}, before);
  if (Object.keys(errors).length) return { ok: false, errors };
  const next = { ...before, ...clean, window: { ...before.window, ...(clean.window || {}) } };
  const restart = cfgLib.needsRestart(before, next);
  const wasTunnel = tunnel.state !== 'off';
  cfg = next;
  cfgLib.saveConfig(dataDir, cfg);
  applyAutostart();

  let restarted = false;
  if (restart) {
    tunnel.stop();
    try {
      await server.restart(cfgLib.buildEnv(cfg, dataDir));
      restarted = true;
    } catch (e) {
      // не получилось: возвращаем прежние настройки
      cfg = before;
      cfgLib.saveConfig(dataDir, cfg);
      try { serverInfo = await server.restart(cfgLib.buildEnv(cfg, dataDir)); } catch { /* покажем ошибку */ }
      const field = e && (e.code === 'EADDRINUSE' || e.code === 'EACCES') ? 'port' : '_';
      if (wasTunnel) startTunnel();
      return { ok: false, errors: { [field]: (e && e.message) || 'Сервер не запустился с новыми настройками' } };
    }
    if (wasTunnel || cfg.tunnelAuto) startTunnel();
    const old = panelOrigin;
    panelOrigin = baseUrl();
    if (old !== panelOrigin && win) setTimeout(() => win.loadURL(panelUrl()), 300);
  } else if ('tunnelAuto' in clean && clean.tunnelAuto !== before.tunnelAuto) {
    if (cfg.tunnelAuto) startTunnel(); else tunnel.stop();
  }
  refreshTray();
  return { ok: true, restarted, ...snapshot() };
});

handle('app:restart', async () => {
  try { serverInfo = await server.restart(cfgLib.buildEnv(cfg, dataDir)); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; }
});
handle('app:quit', () => { app.quit(); return true; });

handle('app:pickDir', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Новая папка данных', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? '' : r.filePaths[0];
});
handle('app:pickFile', async (_e, o = {}) => {
  const r = await dialog.showOpenDialog(win, { title: String(o.title || 'Файл'), properties: ['openFile'], filters: Array.isArray(o.filters) ? o.filters : [] });
  return r.canceled ? '' : r.filePaths[0];
});
handle('app:openDir', () => { shell.openPath(dataDir); return true; });
handle('app:openLogs', () => { shell.showItemInFolder(server.logFile); return true; });
handle('app:logs', () => server.tail(120));
handle('app:copy', (_e, t) => { clipboard.writeText(String(t || '')); return true; });
handle('app:openExternal', (_e, url) => {
  if (/^https?:\/\//i.test(String(url))) { shell.openExternal(String(url)); return true; }
  return false;
});

// Перенос папки данных
handle('app:moveData', async (_e, { dir, mode } = {}) => {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return { ok: false, error: 'Укажите полный путь' };
  if (path.resolve(dir) === path.resolve(dataDir)) return { ok: false, error: 'Это уже текущая папка' };
  const rel = path.relative(path.resolve(dataDir), path.resolve(dir));
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { ok: false, error: 'Нельзя выбрать папку внутри текущей папки данных' };
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return { ok: false, error: `Не удалось создать папку: ${e.message}` }; }
  const info = cfgLib.inspectDir(dir);
  if (!info.writable) return { ok: false, error: 'В эту папку нельзя записывать' };
  if (info.hasDb && mode !== 'use') return { ok: false, exists: true, error: 'В этой папке уже есть данные домофона' };
  if (!info.hasDb && !info.empty && mode !== 'use') return { ok: false, error: 'Папка не пустая. Выберите пустую или новую.' };

  const old = dataDir;
  const wasTunnel = tunnel.state !== 'off';
  gen++;
  setView({ view: 'load', text: 'Переношу данные…' });
  tunnel.stop();
  await server.stop();
  try {
    if (mode !== 'use') cfgLib.copyData(old, dir);
    cfgLib.writeBootstrap(bootFiles, dir);
  } catch (e) {
    await launch();
    if (wasTunnel && server.status === 'running') startTunnel();
    return { ok: false, error: `Не удалось перенести: ${e.message}` };
  }
  dataDir = dir;
  server.close();
  await launch();
  if (wasTunnel && server.status === 'running') startTunnel();
  return { ok: true, old };
});

// Резервные копии
handle('backup:list', () => ({ ok: true, backups: backup.list(dataDir).map((b) => ({ name: b.name, size: b.size, time: b.time, auto: b.auto })) }));
handle('backup:create', async () => {
  server.send({ type: 'flush' });
  await new Promise((r) => setTimeout(r, 500));
  const r = backup.create(dataDir);
  if (r.ok) backup.prune(dataDir, cfg.backupKeep);
  return r.ok ? { ok: true, name: path.basename(r.file) } : r;
});

async function doRestore(file) {
  const chk = backup.check(file);
  if (!chk.ok) return chk; // плохой файл: ничего не останавливаем
  const wasTunnel = tunnel.state !== 'off';
  gen++;
  setView({ view: 'load', text: 'Восстанавливаю базу…' });
  tunnel.stop();
  await server.stop();
  const r = backup.restore(dataDir, file);
  await launch();
  if (wasTunnel && server.status === 'running') startTunnel();
  return r;
}
handle('backup:restore', async (_e, name) => {
  const b = backup.list(dataDir).find((x) => x.name === name);
  if (!b) return { ok: false, error: 'Копия не найдена' };
  return doRestore(b.file);
});
handle('backup:pickRestore', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Файл базы (db.json)', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (r.canceled) return { ok: false, canceled: true };
  return doRestore(r.filePaths[0]);
});

handle('tunnel:set', (_e, on) => {
  if (on) startTunnel(); else tunnel.stop();
  return { ok: true, ...tunnel.snapshot() };
});

// ——— жизненный цикл ———
app.on('certificate-error', (event, _wc, url, _err, _cert, cb) => {
  // самоподписанный сертификат разрешён только для собственного сервера на этом компьютере
  try {
    const u = new URL(url);
    if ((u.hostname === 'localhost' || u.hostname === '127.0.0.1') && cfg && String(u.port) === String(cfg.port)) {
      event.preventDefault();
      return cb(true);
    }
  } catch { /* некорректный адрес */ }
  cb(false);
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  // камера и микрофон нужны панели (сканирование билета), остальное запрещено
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => {
    const u = wc.getURL();
    const own = u.startsWith('file://') || (panelOrigin && u.startsWith(panelOrigin));
    cb(!!own && ['media', 'clipboard-sanitized-write', 'fullscreen', 'notifications'].includes(perm));
  });
  // конфиг читаем заранее: размер окна и «запускаться свёрнутой» нужны до показа окна
  bootFiles = cfgLib.bootCandidates(exeDir, app.getPath('userData'));
  const boot = cfgLib.readBootstrap(bootFiles);
  if (boot) { try { cfg = cfgLib.loadConfig(boot.dataDir); } catch { cfg = null; } }
  if (cfg && cfg.minimizeToTray) buildTray();
  createWindow();
  resolveDataDir();
});

app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  saveBounds();
  clearInterval(backupTimer);
  tunnel.stop();
  const force = setTimeout(() => app.exit(0), 8000);
  server.stop().finally(() => { clearTimeout(force); server.close(); app.exit(0); });
});

app.on('window-all-closed', () => {
  // со значком в трее остаёмся работать, иначе закрытие окна = выход
  if (!(cfg && cfg.minimizeToTray && tray)) app.quit();
});
