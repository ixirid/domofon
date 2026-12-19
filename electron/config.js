'use strict';
// Настройки приложения и «указатель» на папку данных. Без зависимости от Electron: проверяется обычным Node.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const BOOT_NAME = 'domofon.json'; // рядом с .exe (или в AppData, если рядом писать нельзя)
const CONFIG_NAME = 'config.json'; // в папке данных

const DEFAULTS = {
  port: 3000,
  httpsMode: 'self', // self: свой сертификат создаётся сам, off: обычный http, custom: файлы сертификата
  sslCert: '',
  sslKey: '',
  adminPassword: '',
  kioskKey: '',
  relayUrl: '',
  nfcPort: 0, // 0: PORT + 1
  trustProxy: false,
  minimizeToTray: true,
  startHidden: false,
  autostart: false,
  tunnelAuto: false,
  backupAuto: true,
  backupKeep: 7,
  window: { width: 1380, height: 900, x: null, y: null, maximized: false },
};

const HTTPS_MODES = ['self', 'off', 'custom'];

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// Можно ли создать в папке файлы (создаёт папку при необходимости)
function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const t = path.join(dir, `.w-${process.pid}-${Date.now()}`);
    fs.writeFileSync(t, '1');
    fs.unlinkSync(t);
    return true;
  } catch {
    return false;
  }
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJson(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

// ── указатель на папку данных ──
function bootCandidates(exeDir, userData) {
  const list = [];
  if (exeDir) list.push(path.join(exeDir, BOOT_NAME));
  if (userData) list.push(path.join(userData, 'bootstrap.json'));
  return list;
}

function readBootstrap(candidates) {
  for (const f of candidates) {
    const j = readJson(f);
    if (j && typeof j.dataDir === 'string' && j.dataDir && path.isAbsolute(j.dataDir)) return { dataDir: j.dataDir, file: f };
  }
  return null;
}

// Пишет в первый доступный для записи вариант, остальные устаревшие указатели удаляет
function writeBootstrap(candidates, dataDir) {
  let written = null;
  for (const f of candidates) {
    if (!written) {
      try {
        writeJsonAtomic(f, { dataDir });
        written = f;
      } catch { /* пробуем следующий */ }
    } else {
      try { fs.unlinkSync(f); } catch { /* нет файла */ }
    }
  }
  return written;
}

// ── пароль ──
const PASS_CHARS = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function generatePassword(len = 12) {
  let s = '';
  for (let i = 0; i < len; i++) s += PASS_CHARS[crypto.randomInt(0, PASS_CHARS.length)];
  return s;
}

// ── проверка ──
// Возвращает { clean, errors }: clean только из известных полей, errors { поле: текст }
function validate(input, current) {
  const base = { ...DEFAULTS, ...(current || {}) };
  const i = input && typeof input === 'object' ? input : {};
  const c = { ...base };
  const errors = {};

  if ('port' in i) {
    const n = Number(i.port);
    if (Number.isInteger(n) && n >= 1024 && n <= 65535) c.port = n;
    else errors.port = 'Порт: число от 1024 до 65535';
  }
  if ('nfcPort' in i) {
    const n = Number(i.nfcPort);
    if (Number.isInteger(n) && (n === 0 || (n >= 1024 && n <= 65535))) c.nfcPort = n;
    else errors.nfcPort = 'NFC-порт: 0 (авто) или число от 1024 до 65535';
  }
  if ('httpsMode' in i) {
    if (HTTPS_MODES.includes(i.httpsMode)) c.httpsMode = i.httpsMode;
    else errors.httpsMode = 'Неизвестный режим';
  }
  for (const k of ['sslCert', 'sslKey']) {
    if (k in i) c[k] = String(i[k] ?? '').trim().slice(0, 500);
  }
  if ('adminPassword' in i) {
    const p = String(i.adminPassword ?? '');
    if (p.length >= 4 && p.length <= 100 && p === p.trim()) c.adminPassword = p;
    else errors.adminPassword = 'Пароль: от 4 до 100 символов, без пробелов по краям';
  }
  if ('kioskKey' in i) {
    const k = String(i.kioskKey ?? '').trim();
    if (/^[A-Za-z0-9._~-]{0,100}$/.test(k)) c.kioskKey = k;
    else errors.kioskKey = 'Ключ киоска: латиница, цифры и знаки . _ ~ -';
  }
  if ('relayUrl' in i) {
    const u = String(i.relayUrl ?? '').trim();
    if (!u || /^https?:\/\/\S+$/i.test(u)) c.relayUrl = u;
    else errors.relayUrl = 'Адрес реле должен начинаться с http:// или https://';
  }
  for (const k of ['trustProxy', 'minimizeToTray', 'startHidden', 'autostart', 'tunnelAuto', 'backupAuto']) {
    if (k in i) c[k] = !!i[k];
  }
  if ('backupKeep' in i) {
    const n = Number(i.backupKeep);
    if (Number.isInteger(n) && n >= 1 && n <= 60) c.backupKeep = n;
    else errors.backupKeep = 'Копий: от 1 до 60';
  }
  if ('window' in i && i.window && typeof i.window === 'object') {
    const w = i.window;
    const num = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
    c.window = {
      width: Math.min(4000, Math.max(900, num(w.width, base.window.width))),
      height: Math.min(3000, Math.max(600, num(w.height, base.window.height))),
      x: w.x === null || w.x === undefined ? null : num(w.x, null),
      y: w.y === null || w.y === undefined ? null : num(w.y, null),
      maximized: !!w.maximized,
    };
  }
  if (c.httpsMode === 'custom') {
    if (!c.sslCert || !c.sslKey) errors.sslCert = 'Для своего сертификата укажите оба файла';
    else if (!fs.existsSync(c.sslCert) || !fs.existsSync(c.sslKey)) errors.sslCert = 'Файл сертификата или ключа не найден';
  }
  return { clean: c, errors };
}

function loadConfig(dataDir) {
  const raw = readJson(path.join(dataDir, CONFIG_NAME)) || {};
  const { clean } = validate(raw, DEFAULTS);
  // повреждённые поля (например, порт) молча заменяются значениями по умолчанию
  return { ...DEFAULTS, ...clean, window: { ...DEFAULTS.window, ...clean.window } };
}

function saveConfig(dataDir, cfg) {
  writeJsonAtomic(path.join(dataDir, CONFIG_NAME), cfg);
}

// ── окружение для сервера ──
function buildEnv(cfg, dataDir, base = process.env) {
  const env = { ...base };
  env.ELECTRON_RUN_AS_NODE = '1';
  env.DATA_DIR = dataDir;
  env.PORT = String(cfg.port);
  env.HTTPS = cfg.httpsMode === 'off' ? '0' : '1';
  env.ADMIN_PASSWORD = cfg.adminPassword;
  env.KIOSK_KEY = cfg.kioskKey || '';
  env.RELAY_URL = cfg.relayUrl || '';
  env.TRUST_PROXY = cfg.trustProxy ? '1' : '0';
  env.NFC_HTTP_PORT = cfg.nfcPort ? String(cfg.nfcPort) : '';
  env.PUBLIC_URL = '';
  if (cfg.httpsMode === 'custom') {
    env.SSL_CERT = cfg.sslCert;
    env.SSL_KEY = cfg.sslKey;
  } else {
    env.SSL_CERT = '';
    env.SSL_KEY = '';
  }
  env.ENV_FILE = path.join(dataDir, 'nonexistent.env'); // .env из других мест не подмешиваем
  return env;
}

// Поля, после изменения которых нужно перезапустить сервер
const RESTART_KEYS = ['port', 'nfcPort', 'httpsMode', 'sslCert', 'sslKey', 'adminPassword', 'kioskKey', 'relayUrl', 'trustProxy'];
function needsRestart(before, after) {
  return RESTART_KEYS.some((k) => before[k] !== after[k]);
}

function suggestDirs(exeDir, docsDir) {
  const out = [];
  if (exeDir) out.push({ label: 'Рядом с программой', dir: path.join(exeDir, 'Domofon-data') });
  out.push({ label: 'Документы', dir: path.join(docsDir || path.join(os.homedir(), 'Documents'), 'Domofon') });
  return out;
}

// Что лежит в выбранной папке (для мастера первого запуска)
function inspectDir(dir) {
  const info = { exists: isDir(dir), writable: false, hasConfig: false, hasDb: false, empty: true };
  if (!info.exists) {
    info.writable = isWritableDir(dir);
    return info;
  }
  info.writable = isWritableDir(dir);
  info.hasConfig = fs.existsSync(path.join(dir, CONFIG_NAME));
  info.hasDb = fs.existsSync(path.join(dir, 'db.json'));
  try { info.empty = fs.readdirSync(dir).length === 0; } catch { info.empty = false; }
  return info;
}

// Копирование данных в новую папку (без профиля браузера и логов)
function copyData(from, to) {
  fs.mkdirSync(to, { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    force: true,
    filter: (src) => {
      const rel = path.relative(from, src);
      if (!rel) return true;
      const top = rel.split(path.sep)[0];
      return top !== 'profile' && top !== 'logs';
    },
  });
}

module.exports = {
  DEFAULTS, HTTPS_MODES, BOOT_NAME, CONFIG_NAME,
  isDir, isWritableDir, readJson, writeJsonAtomic,
  bootCandidates, readBootstrap, writeBootstrap,
  generatePassword, validate, loadConfig, saveConfig, buildEnv, needsRestart,
  suggestDirs, inspectDir, copyData,
};
