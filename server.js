'use strict';

const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: process.env.ENV_FILE || path.join(__dirname, '.env') });
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ───────────────────────── Настройки ─────────────────────────
const PORT = Number(process.env.PORT) || 3000;
const USE_HTTPS = (process.env.HTTPS || '1') !== '0';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const KIOSK_KEY = process.env.KIOSK_KEY || '';
const RELAY_URL = process.env.RELAY_URL || '';
let PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
// Отдельный обычный HTTP-порт только для NFC (Команды iOS не доверяют самоподписанному сертификату).
// 0 = выключен. По умолчанию PORT + 1, и только когда основной сервер работает по HTTPS.
const NFC_PORT_RAW = process.env.NFC_HTTP_PORT;
const NFC_HTTP_PORT = NFC_PORT_RAW === undefined || NFC_PORT_RAW === '' ? PORT + 1 : Number(NFC_PORT_RAW) || 0;
const SESSION_TTL = 120; // секунд жизни QR-сессии

const ROOT = __dirname;
const PUB = path.join(ROOT, 'public');
// Папка данных: задаётся приложением для Windows (DATA_DIR), иначе data рядом с сервером
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const AUTH_METHODS = ['code', 'ticket', 'qr', 'nfc'];
const METHOD_NAMES = {
  code: 'ввод кода',
  ticket: 'билет (камера киоска)',
  qr: 'QR-код и телефон',
  nfc: 'NFC-карта',
};

const REASONS = {
  door_locked: 'Дверь заблокирована администратором',
  method_locked: 'Администратор выбрал другой способ входа',
  not_found: 'Билет не найден в системе',
  bad_card: 'Карта не найдена в системе',
  bad_app: 'Неверный ключ приложения',
  bad_bio: 'Отпечаток не подтверждён',
  blocked: 'Пропуск заблокирован',
  expired: 'Срок действия пропуска истёк',
  exhausted: 'Лимит использований исчерпан',
  bad_code: 'Неверный код',
  throttled: 'Слишком много попыток. Подождите немного',
  bad_session: 'Ссылка устарела. Отсканируйте QR-код на домофоне снова',
  rate: 'Слишком много запросов. Подождите минуту',
};

// ───────────────────────── Утилиты ─────────────────────────
const str = (v, max = 100) => String(v ?? '').trim().slice(0, max);
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function lanIP() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if ((i.family === 'IPv4' || i.family === 4) && !i.internal) return i.address;
    }
  }
  return 'localhost';
}

const hits = new Map(); // "bucket|ip" -> { n, reset }
function hit(bucket, ip, limit) {
  const now = Date.now();
  const k = `${bucket}|${ip}`;
  let r = hits.get(k);
  if (!r || now > r.reset) {
    r = { n: 0, reset: now + 60000 };
    hits.set(k, r);
  }
  r.n++;
  return r.n > limit;
}
// Проверка лимита без увеличения счётчика
function over(bucket, ip, limit) {
  const r = hits.get(`${bucket}|${ip}`);
  return !!r && Date.now() <= r.reset && r.n >= limit;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
}, 60000).unref();

// Настоящий адрес клиента. За туннелем (cloudflared) все запросы приходят с 127.0.0.1,
// и без этого лимиты делились бы между всеми посетителями. Заголовку верим только от локальной программы.
function clientIp(req) {
  const raw = (req.socket && req.socket.remoteAddress) || req.ip || '';
  const local = raw === '127.0.0.1' || raw === '::1' || raw === '::ffff:127.0.0.1';
  if (local && !TRUST_PROXY && req.headers) {
    const h = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'];
    if (h) return String(h).split(',')[0].trim().slice(0, 64);
  }
  return req.ip || raw;
}

// ───────────────────────── База данных (JSON-файл) ─────────────────────────
const DEFAULTS = {
  settings: {
    code: '1234',
    openSeconds: 5,
    lockdown: false,
    authMethod: null,
    stickyAuth: false,
    callsEnabled: true,
    quickReplies: ['Сейчас открою', 'Подождите минуту', 'Вас не ждали', 'Позвоните по телефону'],
    prefs: null, // заполняется ниже через cleanPrefs
  },
  otp: [],
  tickets: [],
  cards: [],
  logs: [],
  stats: { day: '', entries: 0, denied: 0, calls: 0 },
};

// ───────────────────────── Настройки панели (оформление, звук, поведение) ─────────────────────────
// Хранятся на сервере: одинаковы во всех окнах панели, оформление можно применить и к киоску.
const PREFS_DEFAULT = {
  appearance: { preset: 'indigo', hue: 250, sat: 42, bg: 'aurora', glass: 55, radius: 'medium', font: 100, motion: true, density: 'normal', kiosk: true },
  sounds: { ring: true, tone: 'soft', volume: 70, beep: true },
  notify: { call: true, denied: false },
  panel: { confirmLock: true, autoCamera: true, hotkeys: true },
};
const num = (v, lo, hi, d) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const pick = (v, list, d) => (list.includes(v) ? v : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);

// Принимает любые данные, возвращает полный проверенный набор. cur: текущие значения для частичного обновления.
function cleanPrefs(inp, cur) {
  const base = cur || PREFS_DEFAULT;
  const i = inp && typeof inp === 'object' ? inp : {};
  const a = { ...base.appearance, ...(i.appearance && typeof i.appearance === 'object' ? i.appearance : {}) };
  const so = { ...base.sounds, ...(i.sounds && typeof i.sounds === 'object' ? i.sounds : {}) };
  const no = { ...base.notify, ...(i.notify && typeof i.notify === 'object' ? i.notify : {}) };
  const pa = { ...base.panel, ...(i.panel && typeof i.panel === 'object' ? i.panel : {}) };
  const D = PREFS_DEFAULT;
  return {
    appearance: {
      preset: pick(a.preset, ['indigo', 'ocean', 'emerald', 'graphite', 'plum', 'amber', 'custom'], D.appearance.preset),
      hue: num(a.hue, 0, 360, D.appearance.hue),
      sat: num(a.sat, 12, 70, D.appearance.sat),
      bg: pick(a.bg, ['aurora', 'mesh', 'grid', 'flat'], D.appearance.bg),
      glass: num(a.glass, 0, 100, D.appearance.glass),
      radius: pick(a.radius, ['small', 'medium', 'large'], D.appearance.radius),
      font: num(a.font, 85, 125, D.appearance.font),
      motion: bool(a.motion, D.appearance.motion),
      density: pick(a.density, ['compact', 'normal', 'roomy'], D.appearance.density),
      kiosk: bool(a.kiosk, D.appearance.kiosk),
    },
    sounds: {
      ring: bool(so.ring, D.sounds.ring),
      tone: pick(so.tone, ['soft', 'bell', 'digital', 'chime'], D.sounds.tone),
      volume: num(so.volume, 0, 100, D.sounds.volume),
      beep: bool(so.beep, D.sounds.beep),
    },
    notify: { call: bool(no.call, D.notify.call), denied: bool(no.denied, D.notify.denied) },
    panel: {
      confirmLock: bool(pa.confirmLock, D.panel.confirmLock),
      autoCamera: bool(pa.autoCamera, D.panel.autoCamera),
      hotkeys: bool(pa.hotkeys, D.panel.hotkeys),
    },
  };
}

function loadDB() {
  try {
    const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    return {
      settings: {
        ...DEFAULTS.settings,
        ...(raw.settings || {}),
        prefs: cleanPrefs((raw.settings || {}).prefs, PREFS_DEFAULT),
      },
      otp: Array.isArray(raw.otp) ? raw.otp : [],
      tickets: Array.isArray(raw.tickets) ? raw.tickets : [],
      cards: Array.isArray(raw.cards) ? raw.cards : [],
      logs: Array.isArray(raw.logs) ? raw.logs : [],
      stats: { ...DEFAULTS.stats, ...(raw.stats || {}) },
    };
  } catch {
    const d = JSON.parse(JSON.stringify(DEFAULTS));
    d.settings.prefs = cleanPrefs(null, PREFS_DEFAULT);
    return d;
  }
}

const db = loadDB();
if (!db.settings.appKey) db.settings.appKey = crypto.randomBytes(18).toString('base64url');
if (!AUTH_METHODS.includes(db.settings.authMethod)) db.settings.authMethod = null;

function writeDB() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error('Не удалось сохранить базу:', e.message);
  }
}

let saveTimer = null;
function saveDB() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeDB();
  }, 250);
}
function flushDB() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  writeDB();
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    flushDB();
    process.exit(0);
  });
}
// Приложение для Windows общается с сервером через IPC (на Windows сигналы не дают сохранить базу)
process.on('message', (m) => {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'shutdown') {
    flushDB();
    process.exit(0);
  }
  if (m.type === 'public-url') PUBLIC_URL = String(m.url || '').replace(/\/+$/, '');
  if (m.type === 'flush') flushDB();
});
// родитель (программа для Windows) пропал: сохраняем базу и выходим, чтобы не держать порт
if (typeof process.send === 'function') process.on('disconnect', () => { flushDB(); process.exit(0); });
const tell = (msg) => {
  if (typeof process.send === 'function') {
    try { process.send(msg); } catch { /* канал закрыт */ }
  }
};

// ───────────────────────── Состояние ─────────────────────────
let io = null;
let kiosk = null; // сокет киоска

const state = {
  lockdown: !!db.settings.lockdown,
  doorOpen: false,
  call: null, // { at, answered }
  kioskOnline: false,
  // способ входа, выбранный администратором: { method, at } или null
  authRequest: db.settings.authMethod ? { method: db.settings.authMethod, at: Date.now() } : null,
  enroll: null, // регистрация билета с киоска: { timer }
  cardEnroll: null, // ожидание NFC-карты от приложения на телефоне: { timer }
  notice: null, // сообщение на весь экран: { id, text, dismissible, until, timer }
};

const callsOn = () => db.settings.callsEnabled !== false;

const publicState = () => ({
  lockdown: state.lockdown,
  doorOpen: state.doorOpen,
  call: state.call,
  kioskOnline: state.kioskOnline,
  authRequest: state.authRequest,
  stickyAuth: !!db.settings.stickyAuth,
  openSeconds: db.settings.openSeconds,
  callsEnabled: callsOn(),
  prefs: db.settings.prefs,
  enroll: !!state.enroll,
  cardEnroll: !!state.cardEnroll,
  // left: сколько миллисекунд осталось (null = пока администратор не уберёт); часы киоска не нужны
  notice: state.notice
    ? {
        id: state.notice.id,
        text: state.notice.text,
        dismissible: state.notice.dismissible,
        left: state.notice.until ? Math.max(0, state.notice.until - Date.now()) : null,
      }
    : null,
});

const adminSettings = () => ({
  code: db.settings.code,
  openSeconds: db.settings.openSeconds,
  quickReplies: db.settings.quickReplies,
});

const broadcastState = () => io && io.emit('state', publicState());
const emitTickets = () => io && io.to('admins').emit('tickets', db.tickets);
const emitCards = () => io && io.to('admins').emit('cards', db.cards);
const emitOtp = () => io && io.to('admins').emit('otp', db.otp);

function freshStats() {
  const d = dayKey();
  if (db.stats.day !== d) db.stats = { day: d, entries: 0, denied: 0, calls: 0 };
  return db.stats;
}
function bump(key) {
  freshStats()[key]++;
  saveDB();
  if (io) io.to('admins').emit('stats', db.stats);
}

function log(type, text) {
  const e = { t: Date.now(), type, text };
  db.logs.push(e);
  if (db.logs.length > 500) db.logs.splice(0, db.logs.length - 500);
  saveDB();
  if (io) io.to('admins').emit('log', e);
}

function setAuth(method) {
  state.authRequest = method ? { method, at: Date.now() } : null;
  db.settings.authMethod = method || null;
  saveDB();
}

// ───────────────────────── Дверь ─────────────────────────
let doorTimer = null;
let doorUntil = 0;
let doorBy = ''; // кто открыл дверь последним: card:<id> для NFC

function relay(action) {
  if (!RELAY_URL) return;
  fetch(RELAY_URL.replace('{action}', action)).catch((e) =>
    console.error('Реле недоступно:', e.message)
  );
}

function openDoor(by, label, extra = {}) {
  clearTimeout(doorTimer);
  doorBy = '';
  const seconds = db.settings.openSeconds;
  state.doorOpen = true;
  doorUntil = Date.now() + seconds * 1000;
  state.call = null;
  if (!db.settings.stickyAuth) setAuth(null);
  bump('entries');
  log('door', `Дверь открыта: ${label}`);
  relay('open');
  if (io) {
    io.to('kiosk').emit('door:granted', {
      by,
      label,
      seconds,
      who: extra.who || '',
      usesLeft: extra.usesLeft ?? null,
    });
  }
  broadcastState();
  doorTimer = setTimeout(() => {
    state.doorOpen = false;
    relay('close');
    broadcastState();
  }, seconds * 1000);
}

// Открыть дверь по билету или карте
function grant(by, label, item) {
  openDoor(by, label, {
    who: item.name || '',
    usesLeft: item.maxUses > 0 ? Math.max(0, item.maxUses - item.uses) : null,
  });
}

// ───────────────────────── Сообщение на весь экран ─────────────────────────
let noticeSeq = 0;

function clearNotice(why) {
  if (!state.notice) return false;
  clearTimeout(state.notice.timer);
  state.notice = null;
  if (why) log('notice', why);
  broadcastState();
  return true;
}

// seconds: 0 = пока администратор не уберёт
function setNotice(text, seconds, dismissible) {
  if (state.notice) clearTimeout(state.notice.timer);
  const n = { id: ++noticeSeq, text, dismissible, until: seconds > 0 ? Date.now() + seconds * 1000 : null, timer: null };
  if (n.until) {
    n.timer = setTimeout(() => {
      if (state.notice === n) clearNotice();
    }, seconds * 1000);
  }
  state.notice = n;
  broadcastState();
}

// ───────────────────────── Регистрация билета с киоска ─────────────────────────
const ENROLL_MS = 180000;

function endEnroll() {
  if (!state.enroll) return false;
  clearTimeout(state.enroll.timer);
  state.enroll = null;
  broadcastState();
  return true;
}

function startEnroll() {
  if (state.enroll) clearTimeout(state.enroll.timer);
  const e = { timer: null };
  e.timer = setTimeout(() => {
    if (state.enroll === e) {
      endEnroll();
      if (io) io.to('admins').emit('enroll:end', { reason: 'timeout' });
      log('ticket', 'Регистрация билета с киоска: время вышло');
    }
  }, ENROLL_MS);
  state.enroll = e;
  broadcastState();
}

// ───────────────────────── Добавление карты с приложения ─────────────────────────
function endCardEnroll() {
  if (!state.cardEnroll) return false;
  clearTimeout(state.cardEnroll.timer);
  state.cardEnroll = null;
  broadcastState();
  return true;
}

function startCardEnroll() {
  if (state.cardEnroll) clearTimeout(state.cardEnroll.timer);
  const e = { timer: null };
  e.timer = setTimeout(() => {
    if (state.cardEnroll === e) {
      endCardEnroll();
      if (io) io.to('admins').emit('cenroll:end', { reason: 'timeout' });
      log('card', 'Добавление карты с телефона: время вышло');
    }
  }, ENROLL_MS);
  state.cardEnroll = e;
  broadcastState();
}

// UID метки: 4, 7 или 10 байт в виде шестнадцатеричной строки
const UID_RE = /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/;
const normUid = (v) => String(v ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase().slice(0, 20);

// ───────────────────────── Проверка доступа ─────────────────────────
// Единое правило для всех способов входа:
//  - если администратор выбрал способ, работает ТОЛЬКО он (и даже при блокировке двери);
//  - если способ не выбран, блокировка двери запрещает всё.
function gate(method) {
  const req = state.authRequest;
  if (req && req.method !== method) return 'method_locked';
  if (state.lockdown && !req) return 'door_locked';
  return null;
}

function passProblem(p) {
  if (!p) return 'not_found';
  if (p.blocked) return 'blocked';
  if (p.expiresAt && Date.now() > p.expiresAt) return 'expired';
  if (p.maxUses > 0 && p.uses >= p.maxUses) return 'exhausted';
  return null;
}

function consume(p) {
  p.uses++;
  p.lastUsedAt = Date.now();
  saveDB();
}

function denyAccess(reason, what, notifyKiosk = true) {
  const text = REASONS[reason] || 'Доступ запрещён';
  bump('denied');
  log('deny', `Отказ (${what}): ${text}`);
  if (notifyKiosk && io) io.to('kiosk').emit('access:denied', { reason, text });
  return text;
}

const codeGuard = { fails: 0, until: 0 };

function checkCode(code) {
  const now = Date.now();
  if (now < codeGuard.until) {
    return { ok: false, reason: 'throttled', wait: Math.ceil((codeGuard.until - now) / 1000) };
  }
  const g = gate('code');
  if (g) return { ok: false, reason: g };
  if (/^\d{4}$/.test(code)) {
    if (safeEqual(code, db.settings.code)) {
      codeGuard.fails = 0;
      return { ok: true };
    }
    // одноразовый код: срабатывает один раз и исчезает
    const i = db.otp.findIndex((o) => safeEqual(code, o.code));
    if (i >= 0) {
      const [o] = db.otp.splice(i, 1);
      saveDB();
      emitOtp();
      codeGuard.fails = 0;
      return { ok: true, otp: o };
    }
  }
  codeGuard.fails++;
  if (codeGuard.fails >= 5) {
    codeGuard.until = now + 30000;
    codeGuard.fails = 0;
  }
  return { ok: false, reason: 'bad_code' };
}

// method: 'ticket' (камера киоска) или 'qr' (камера телефона)
function useTicket(number, method) {
  const g = gate(method);
  if (g) return { ok: false, reason: g };
  const t = db.tickets.find((x) => x.number === number);
  const p = passProblem(t);
  if (p) return { ok: false, reason: p, item: t };
  consume(t);
  emitTickets();
  return { ok: true, item: t };
}

function useCard(token) {
  const card = db.cards.find((c) => safeEqual(c.token, token));
  if (!card) return { ok: false, reason: 'bad_card' };
  const g = gate('nfc');
  if (g) return { ok: false, reason: g, item: card };
  const p = passProblem(card);
  if (p) return { ok: false, reason: p, item: card };
  consume(card);
  emitCards();
  return { ok: true, item: card };
}

// ───────────────────────── QR-сессии (для телефона) ─────────────────────────
const scanSessions = new Map(); // token -> { exp }
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of scanSessions) if (v.exp < now) scanSessions.delete(k);
}, 30000).unref();

function pickBase(origin) {
  if (PUBLIC_URL) return PUBLIC_URL;
  try {
    const u = new URL(String(origin || ''));
    if (/^https?:$/.test(u.protocol) && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
      return u.origin;
    }
  } catch {
    /* игнорируем */
  }
  return `${USE_HTTPS ? 'https' : 'http'}://${lanIP()}:${PORT}`;
}

// Адрес для NFC-автоматизаций iOS: нужен http или нормальный сертификат
function nfcBase(origin) {
  if (PUBLIC_URL) return PUBLIC_URL;
  if (USE_HTTPS && NFC_HTTP_PORT) return `http://${lanIP()}:${NFC_HTTP_PORT}`;
  return pickBase(origin);
}

async function createScanSession(origin) {
  if (state.authRequest && state.authRequest.method !== 'qr') {
    return { ok: false, reason: 'method_locked' };
  }
  const token = crypto.randomBytes(9).toString('base64url');
  scanSessions.set(token, { exp: Date.now() + SESSION_TTL * 1000 });
  const url = `${pickBase(origin)}/scan?s=${token}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { ok: true, url, svg, expiresIn: SESSION_TTL };
}

// ───────────────────────── HTTP ─────────────────────────
const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', true);
app.use(express.json({ limit: '10kb' }));
app.use(express.static(PUB, { index: false }));

const nm = (...p) => path.join(ROOT, 'node_modules', ...p);
app.use('/vendor/zxing', express.static(nm('@zxing', 'library', 'umd')));
app.use('/vendor/jsbarcode', express.static(nm('jsbarcode', 'dist')));

app.get('/', (_req, res) => res.sendFile(path.join(PUB, 'kiosk.html')));
app.get('/admin', (_req, res) => res.sendFile(path.join(PUB, 'admin.html')));
app.get('/scan', (_req, res) => res.sendFile(path.join(PUB, 'scan.html')));

// Манифест киоска (полный экран на iPhone/iPad/Android). Ключ киоска переносится в start_url.
app.get('/manifest.webmanifest', (req, res) => {
  const key = str(req.query.key, 100);
  res.type('application/manifest+json').json({
    name: 'Домофон',
    short_name: 'Домофон',
    start_url: '/' + (key ? '?key=' + encodeURIComponent(key) : ''),
    scope: '/',
    display: 'fullscreen',
    display_override: ['fullscreen', 'standalone'],
    orientation: 'any',
    background_color: '#0f0c29',
    theme_color: '#0f0c29',
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  });
});

app.get('/api/session', (req, res) => {
  const s = scanSessions.get(String(req.query.s || ''));
  if (!s || s.exp < Date.now()) return res.json({ ok: false, text: REASONS.bad_session });
  res.json({ ok: true, expiresIn: Math.round((s.exp - Date.now()) / 1000) });
});

// Билет, отсканированный камерой телефона
app.post('/api/scan', (req, res) => {
  if (hit('scan', clientIp(req), 15)) return res.json({ ok: false, reason: 'rate', text: REASONS.rate });

  const token = str(req.body && req.body.session, 40);
  const number = str(req.body && req.body.ticket, 64);
  const sess = scanSessions.get(token);
  if (!sess || sess.exp < Date.now()) {
    return res.json({ ok: false, reason: 'bad_session', text: REASONS.bad_session });
  }
  if (!number) return res.json({ ok: false, reason: 'not_found', text: REASONS.not_found });

  const r = useTicket(number, 'qr');
  if (r.ok) {
    scanSessions.delete(token);
    const t = r.item;
    grant('ticket', `Билет ${t.number}${t.name ? ` (${t.name})` : ''}`, t);
    return res.json({
      ok: true,
      name: t.name || '',
      usesLeft: t.maxUses > 0 ? Math.max(0, t.maxUses - t.uses) : null,
    });
  }
  const text = denyAccess(r.reason, `билет ${number}`);
  res.json({ ok: false, reason: r.reason, text });
});

function createCard({ name, maxUses = 0, expiresAt = null, uid = '' }) {
  const card = {
    id: crypto.randomUUID(),
    token: crypto.randomBytes(18).toString('base64url'),
    name,
    uid: uid || '',
    maxUses,
    uses: 0,
    blocked: false,
    expiresAt,
    createdAt: Date.now(),
    lastUsedAt: null,
  };
  db.cards.unshift(card);
  saveDB();
  emitCards();
  log('card', `Добавлена карта «${name}»${uid ? ' (UID ' + uid + ')' : ''}`);
  return card;
}

// NFC-карта: iPhone (Команды → Автоматизация → NFC) присылает POST с секретным ключом карты.
// Правила, чтобы карта срабатывала всегда:
//  - лимит считает только неизвестные ключи (подбор), а не обычные касания;
//  - повторное касание, пока дверь уже открыта, не тратит проход (iPhone иногда шлёт запрос дважды);
//  - любое касание, включая отказ, попадает в журнал.
const NFC_FAIL_LIMIT = 20; // неизвестных ключей в минуту с одного адреса
const NFC_FLOOD_LIMIT = 300; // всего запросов в минуту: защита от потока, обычные касания не затрагивает

function nfcHandler(req, res) {
  const ip = clientIp(req);
  if (over('nfc-fail', ip, NFC_FAIL_LIMIT) || hit('nfc', ip, NFC_FLOOD_LIMIT)) {
    log('deny', `NFC: запрос отклонён, слишком много попыток с адреса ${ip}`);
    return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
  }
  const token = str(req.params.token, 80);
  const card = db.cards.find((c) => safeEqual(c.token, token));

  // Дверь уже открыта этой же картой: не списываем проход, просто подтверждаем
  if (card && state.doorOpen && !card.blocked && doorBy === `card:${card.id}` && Date.now() < doorUntil) {
    const left = Math.ceil((doorUntil - Date.now()) / 1000);
    if (io) {
      io.to('kiosk').emit('door:granted', {
        by: 'nfc',
        label: `Карта «${card.name}»`,
        seconds: left,
        who: card.name,
        usesLeft: card.maxUses > 0 ? Math.max(0, card.maxUses - card.uses) : null,
      });
    }
    return res.json({
      ok: true,
      repeat: true,
      name: card.name,
      usesLeft: card.maxUses > 0 ? Math.max(0, card.maxUses - card.uses) : null,
      text: `Дверь уже открыта, проходите, ${card.name}!`,
    });
  }

  const r = useCard(token);
  if (r.ok) {
    const c = r.item;
    grant('nfc', `Карта «${c.name}»`, c);
    doorBy = `card:${c.id}`;
    const left = c.maxUses > 0 ? Math.max(0, c.maxUses - c.uses) : null;
    return res.json({
      ok: true,
      name: c.name,
      usesLeft: left,
      text: `Добро пожаловать, ${c.name}! Дверь открыта.` + (left === null ? '' : ` Осталось проходов: ${left}.`),
    });
  }
  if (r.reason === 'bad_card') hit('nfc-fail', ip, NFC_FAIL_LIMIT);
  const text = denyAccess(r.reason, r.item ? `карта «${r.item.name}»` : 'NFC');
  res.status(403).json({ ok: false, reason: r.reason, text });
}
// ───────────────────────── Отпечаток пальца (Touch ID) ─────────────────────────
// Приложение хранит закрытый ключ в защищённом хранилище iPhone, он открывается только отпечатком.
// Сервер знает лишь публичный ключ: проверяет подпись одноразового вызова и дальше работает как с картой
// (те же лимиты, срок, блокировка). iPhone не говорит, чей именно палец, поэтому привязка идёт к человеку-владельцу телефона.
const bioInvites = new Map(); // код -> { cardId, exp }
const bioChallenges = new Map(); // вызов -> { cardId, exp }
const BIO_INVITE_MS = 10 * 60 * 1000;
const BIO_CHALLENGE_MS = 60 * 1000;
const SPKI_P256 = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of bioInvites) if (v.exp < now) bioInvites.delete(k);
  for (const [k, v] of bioChallenges) if (v.exp < now) bioChallenges.delete(k);
}, 30000).unref();

function bioKeyObject(b64) {
  const raw = Buffer.from(String(b64 || ''), 'base64');
  if (raw.length !== 65 || raw[0] !== 0x04) throw new Error('bad key');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_P256, raw]), format: 'der', type: 'spki' });
}
const bioMessage = (cardId, challenge) => Buffer.from(`domofon:open:${cardId}:${challenge}`, 'utf8');

function createBioInvite(cardId) {
  for (const [k, v] of bioInvites) if (v.cardId === cardId) bioInvites.delete(k);
  let code;
  do code = String(crypto.randomInt(100000, 1000000));
  while (bioInvites.has(code));
  bioInvites.set(code, { cardId, exp: Date.now() + BIO_INVITE_MS });
  return { code, expiresIn: Math.round(BIO_INVITE_MS / 1000) };
}

// ───────────────────────── Приложение для iPhone ─────────────────────────
// Приложение читает UID метки сам (только по нажатию) и присылает его с ключом приложения.
function appAuth(req, res, next) {
  const ip = clientIp(req);
  if (over('app-fail', ip, 20)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
  const key = str(req.get('x-app-key'), 100);
  if (!key || !safeEqual(key, db.settings.appKey)) {
    hit('app-fail', ip, 20);
    return res.status(401).json({ ok: false, reason: 'bad_app', text: REASONS.bad_app });
  }
  next();
}

function registerAppApi(a) {
  a.get('/api/app/status', appAuth, (req, res) => {
    res.set('Cache-Control', 'no-store').json({
      ok: true,
      server: 'domofon',
      cardEnroll: !!state.cardEnroll,
      locked: !!state.lockdown,
      doorOpen: !!state.doorOpen,
      cards: db.cards.length,
      bio: true,
    });
  });

  // Привязка отпечатка к карте: код выдаёт администратор в панели
  a.post('/api/app/bio/bind', appAuth, (req, res) => {
    const ip = clientIp(req);
    if (hit('bio-code', ip, 10)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
    const b = req.body || {};
    const inv = bioInvites.get(str(b.code, 12));
    if (!inv || inv.exp < Date.now()) return res.status(403).json({ ok: false, reason: 'bad_code', text: 'Код привязки неверный или устарел' });
    const card = db.cards.find((c) => c.id === inv.cardId);
    if (!card) return res.status(404).json({ ok: false, reason: 'no_card', text: 'Карта удалена' });
    let pub;
    try {
      bioKeyObject(b.pub);
      pub = str(b.pub, 200);
    } catch {
      return res.status(400).json({ ok: false, reason: 'bad_key', text: 'Ключ отпечатка не принят' });
    }
    bioInvites.delete(str(b.code, 12));
    card.bio = { pub, at: Date.now(), device: str(b.device, 60) };
    saveDB();
    emitCards();
    log('card', `К карте «${card.name}» привязан отпечаток${card.bio.device ? ' (' + card.bio.device + ')' : ''}`);
    if (io) io.to('admins').emit('bio:bound', { id: card.id, name: card.name });
    res.json({ ok: true, id: card.id, name: card.name, text: `Отпечаток привязан к карте «${card.name}»` });
  });

  a.post('/api/app/bio/challenge', appAuth, (req, res) => {
    const ip = clientIp(req);
    if (hit('bio-chal', ip, 60)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
    const card = db.cards.find((c) => c.id === str(req.body && req.body.id, 80));
    if (!card || !card.bio) return res.status(404).json({ ok: false, reason: 'not_bound', text: 'Отпечаток не привязан или отвязан в панели. Привяжите заново' });
    if (bioChallenges.size > 300) bioChallenges.clear();
    const challenge = crypto.randomBytes(24).toString('base64url');
    bioChallenges.set(challenge, { cardId: card.id, exp: Date.now() + BIO_CHALLENGE_MS });
    res.json({ ok: true, challenge, ttl: BIO_CHALLENGE_MS / 1000 });
  });

  a.post('/api/app/bio/open', appAuth, (req, res) => {
    const ip = clientIp(req);
    if (over('bio-fail', ip, 10)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
    const b = req.body || {};
    const challenge = str(b.challenge, 80);
    const rec = bioChallenges.get(challenge);
    bioChallenges.delete(challenge); // вызов одноразовый
    const card = rec && rec.cardId === str(b.id, 80) && rec.exp >= Date.now() ? db.cards.find((c) => c.id === rec.cardId) : null;
    let valid = false;
    if (card && card.bio) {
      try {
        valid = crypto.verify('sha256', bioMessage(card.id, challenge), bioKeyObject(card.bio.pub), Buffer.from(String(b.sig || ''), 'base64'));
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      hit('bio-fail', ip, 10);
      const text = denyAccess('bad_bio', card ? `отпечаток, карта «${card.name}»` : 'отпечаток');
      return res.status(403).json({ ok: false, reason: 'bad_bio', text });
    }
    req.params = { token: card.token };
    nfcHandler(req, res);
  });

  // Открыть дверь меткой
  a.post('/api/app/scan', appAuth, appAuth, (req, res) => {
    const uid = normUid(req.body && req.body.uid);
    if (!UID_RE.test(uid)) return res.status(400).json({ ok: false, reason: 'bad_uid', text: 'Не удалось прочитать метку' });
    const card = db.cards.find((c) => c.uid === uid);
    if (!card) {
      hit('nfc-fail', clientIp(req), NFC_FAIL_LIMIT);
      const text = denyAccess('bad_card', 'метка из приложения');
      return res.status(403).json({ ok: false, reason: 'bad_card', text });
    }
    req.params = { token: card.token };
    nfcHandler(req, res);
  });

  // Добавить карту: администратор ждёт метку в панели, либо карта создаётся сразу с именем
  a.post('/api/app/enroll', appAuth, (req, res) => {
    const ip = clientIp(req);
    if (hit('app-enroll', ip, 60)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
    const b = req.body || {};
    const uid = normUid(b.uid);
    if (!UID_RE.test(uid)) return res.status(400).json({ ok: false, reason: 'bad_uid', text: 'Не удалось прочитать метку' });
    const dup = db.cards.find((c) => c.uid === uid);
    const name = str(b.name, 60);
    if (state.cardEnroll) {
      if (dup) {
        if (io) io.to('admins').emit('cenroll:status', { kind: 'exists', name: dup.name });
        return res.status(409).json({ ok: false, reason: 'exists', name: dup.name, text: `Эта метка уже добавлена: «${dup.name}»` });
      }
      endCardEnroll();
      if (io) io.to('admins').emit('cenroll:value', { uid, name });
      log('card', `С телефона считана новая метка ${uid}`);
      return res.json({ ok: true, mode: 'admin', text: 'Метка передана в панель. Завершите добавление на компьютере' });
    }
    if (dup) return res.status(409).json({ ok: false, reason: 'exists', name: dup.name, text: `Эта метка уже добавлена: «${dup.name}»` });
    if (!name) return res.status(422).json({ ok: false, reason: 'no_name', text: 'Введите имя карты' });
    const card = createCard({ name, maxUses: parseUses(b.maxUses), expiresAt: null, uid });
    res.json({ ok: true, mode: 'created', name: card.name, text: `Карта «${card.name}» добавлена` });
  });
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Страница быстрой настройки: открывается на iPhone по QR-коду из панели. Дверь НЕ открывает.
function nfcSetupPage(card, url) {
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Настройка карты</title>
<style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font:16px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:#fff;background:linear-gradient(135deg,#0f0c29,#302b63,#24243e);padding:max(20px,env(safe-area-inset-top)) 18px 40px}
.w{max-width:460px;margin:0 auto}h1{font-size:26px;margin:8px 0 4px}p{color:rgba(255,255,255,.7);margin:0 0 16px}
.c{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.18);border-radius:20px;padding:16px;margin-bottom:14px}
input{width:100%;padding:13px;border-radius:12px;border:1px solid rgba(255,255,255,.2);background:rgba(0,0,0,.3);color:#fff;font-size:16px}
.b{display:block;width:100%;text-align:center;padding:15px;border-radius:14px;border:0;color:#fff;font:600 17px -apple-system,Segoe UI,sans-serif;text-decoration:none;margin-top:10px;background:linear-gradient(120deg,#7c5cff,#00a8ff)}
.b.g{background:rgba(255,255,255,.14)}ol{margin:0;padding-left:20px}li{margin:8px 0}small{color:rgba(255,255,255,.55)}
</style></head><body><div class="w">
<h1>Карта «${escHtml(card.name)}»</h1><p>Быстрая настройка автоматизации на iPhone</p>
<div class="c"><input id="u" readonly value="${escHtml(url)}">
<button class="b" id="copy">Скопировать адрес</button>
<a class="b g" href="shortcuts://">Открыть «Команды»</a></div>
<div class="c"><ol>
<li>В «Командах»: «Автоматизация» → «+» → <b>NFC</b> → «Сканировать», поднесите карту.</li>
<li>Новая пустая автоматизация → действие <b>«Получить содержимое URL»</b>.</li>
<li>Вставьте скопированный адрес, «Показать больше» → метод <b>POST</b>.</li>
<li>Выключите «Спрашивать до запуска» и сохраните.</li></ol></div>
<small>Эта страница дверь не открывает. Адрес работает как ключ от двери, никому его не показывайте.</small>
</div><script>
document.getElementById('copy').onclick=function(){var i=document.getElementById('u');i.focus();i.select();i.setSelectionRange(0,9999);
try{document.execCommand('copy');this.textContent='Скопировано ✓';}catch(e){this.textContent='Нажмите и удерживайте адрес, затем «Скопировать»';}};
</script></body></html>`;
}

function nfcGet(req, res) {
  const ip = clientIp(req);
  if (over('nfc-fail', ip, NFC_FAIL_LIMIT)) return res.status(429).json({ ok: false, reason: 'rate', text: REASONS.rate });
  const token = str(req.params.token, 80);
  const card = db.cards.find((c) => safeEqual(c.token, token));
  if (!card) {
    hit('nfc-fail', ip, NFC_FAIL_LIMIT);
    return res.status(404).json({ ok: false, reason: 'bad_card', text: REASONS.bad_card });
  }
  const host = (req.get && req.get('host')) || '';
  const url = `${req.protocol || 'http'}://${host}/api/nfc/${card.token}`;
  res.set('Cache-Control', 'no-store').type('html').send(nfcSetupPage(card, url));
}

app.post('/api/nfc/:token', nfcHandler);
app.get('/api/nfc/:token', nfcGet);
registerAppApi(app);

// ───────────────────────── Socket.IO ─────────────────────────
const NUM_RE = /^[\x21-\x7E](?:[\x20-\x7E]{1,62})[\x21-\x7E]$/; // 3–64 символа, печатный ASCII, без пробелов по краям
const noop = () => {};

const parseUses = (v) => Math.max(0, Math.min(100000, parseInt(v, 10) || 0));

// "YYYY-MM-DD" -> конец этого дня (время сервера); пустая строка = без срока
function parseExpires(v) {
  const s = str(v, 10);
  if (!s) return { ok: true, value: null };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { ok: false };
  const t = new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999).getTime();
  return Number.isFinite(t) ? { ok: true, value: t } : { ok: false };
}

function setupKiosk(socket) {
  if (kiosk && kiosk.id !== socket.id) {
    kiosk.emit('kiosk:replaced');
    kiosk.disconnect(true);
  }
  kiosk = socket;
  socket.join('kiosk');
  state.kioskOnline = true;
  state.call = null; // выбранный администратором способ входа сохраняется
  log('system', 'Киоск подключился');
  broadcastState();

  socket.on('call:start', (ack) => {
    const reply = typeof ack === 'function' ? ack : noop;
    if (!callsOn()) return reply({ ok: false, text: 'Звонки отключены' });
    const admins = io.sockets.adapter.rooms.get('admins');
    if (!admins || admins.size === 0) {
      return reply({ ok: false, text: 'Администратор сейчас недоступен' });
    }
    if (state.call) return reply({ ok: true });
    state.call = { at: Date.now(), answered: false };
    bump('calls');
    log('call', 'Входящий вызов с домофона');
    broadcastState();
    reply({ ok: true });
  });

  socket.on('call:cancel', () => {
    if (!state.call) return;
    state.call = null;
    log('call', 'Посетитель отменил вызов');
    broadcastState();
  });

  socket.on('auth:code', (code, ack) => {
    const reply = typeof ack === 'function' ? ack : noop;
    const r = checkCode(str(code, 8));
    if (r.ok) {
      openDoor('code', r.otp ? `Одноразовый код${r.otp.label ? ` «${r.otp.label}»` : ''}` : 'Код');
      return reply({ ok: true });
    }
    const text = denyAccess(r.reason, 'код', false);
    reply({ ok: false, reason: r.reason, text, wait: r.wait });
  });

  // Билет, отсканированный фронтальной камерой киоска
  socket.on('auth:ticket', (value, ack) => {
    const reply = typeof ack === 'function' ? ack : noop;
    if (hit('kiosk-ticket', 'kiosk', 60)) return reply({ ok: false, reason: 'rate', text: REASONS.rate });
    const number = str(value, 64);
    if (!number) return reply({ ok: false, reason: 'not_found', text: REASONS.not_found });
    const r = useTicket(number, 'ticket');
    if (r.ok) {
      const t = r.item;
      grant('ticket', `Билет ${t.number}${t.name ? ` (${t.name})` : ''}`, t);
      return reply({ ok: true });
    }
    const text = denyAccess(r.reason, `билет ${number}`);
    reply({ ok: false, reason: r.reason, text });
  });

  // Регистрация билета: киоск показывает камеру, значение уходит администратору, билет не создаётся сам
  socket.on('enroll:scan', (value, ack) => {
    const reply = typeof ack === 'function' ? ack : noop;
    if (!state.enroll) return reply({ ok: false, text: 'Регистрация не запущена' });
    if (hit('kiosk-enroll', 'kiosk', 60)) return reply({ ok: false, text: REASONS.rate });
    const number = str(value, 200);
    if (!NUM_RE.test(number)) {
      io.to('admins').emit('enroll:status', { kind: 'invalid' });
      return reply({ ok: false, text: 'Этот код не подходит. Покажите другой билет' });
    }
    if (db.tickets.some((t) => t.number === number)) {
      io.to('admins').emit('enroll:status', { kind: 'exists', value: number });
      return reply({ ok: false, text: 'Такой билет уже зарегистрирован' });
    }
    endEnroll();
    io.to('admins').emit('enroll:value', { value: number });
    log('ticket', `С киоска считан новый билет ${number}`);
    reply({ ok: true });
  });

  socket.on('notice:dismiss', (id) => {
    if (state.notice && state.notice.dismissible && (id === undefined || id === state.notice.id)) {
      clearNotice('Посетитель закрыл сообщение на экране');
    }
  });

  socket.on('qr:create', async (origin, ack) => {
    const reply = typeof origin === 'function' ? origin : typeof ack === 'function' ? ack : noop;
    try {
      reply(await createScanSession(typeof origin === 'string' ? origin : ''));
    } catch (e) {
      console.error('QR:', e.message);
      reply({ ok: false });
    }
  });

  // WebRTC: киоск -> админ
  const adminSocket = (id) => {
    const s = io.sockets.sockets.get(id);
    return s && s.data.role === 'admin' ? s : null;
  };
  socket.on('rtc:offer', (d) => {
    const a = adminSocket(d && d.to);
    if (a) a.emit('rtc:offer', { sdp: d.sdp });
  });
  socket.on('rtc:ice', (d) => {
    const a = adminSocket(d && d.to);
    if (a) a.emit('rtc:ice', { candidate: d.candidate });
  });
  socket.on('camera:error', (d) => {
    const a = adminSocket(d && d.to);
    if (a) a.emit('camera:error', { message: str(d.message, 200) });
  });

  socket.on('disconnect', () => {
    if (kiosk && kiosk.id === socket.id) {
      kiosk = null;
      state.kioskOnline = false;
      state.call = null;
      if (endEnroll()) io.to('admins').emit('enroll:end', { reason: 'offline' });
      io.to('admins').emit('camera:ended');
      log('system', 'Киоск отключился');
      broadcastState();
    }
  });
}

function setupAdmin(socket) {
  socket.join('admins');
  socket.emit('init', {
    state: publicState(),
    tickets: db.tickets,
    cards: db.cards,
    settings: adminSettings(),
    otp: db.otp,
    logs: db.logs.slice(-150),
    stats: freshStats(),
    nfcBase: nfcBase(socket.data.origin),
    base: pickBase(socket.data.origin),
    keyRequired: !!KIOSK_KEY,
  });
  log('system', 'Администратор вошёл в панель');

  const on = (event, fn) =>
    socket.on(event, (...args) => {
      const ack = typeof args[args.length - 1] === 'function' ? args.pop() : noop;
      try {
        fn(args[0], ack);
      } catch (e) {
        console.error(event, e);
        ack({ ok: false, text: 'Ошибка сервера' });
      }
    });

  // Дверь
  on('door:open', (_d, ack) => {
    openDoor('admin', 'Администратор');
    ack({ ok: true });
  });

  on('door:lockdown', (d, ack) => {
    state.lockdown = !!(d && d.on);
    db.settings.lockdown = state.lockdown;
    saveDB();
    log('door', state.lockdown ? 'Дверь заблокирована администратором' : 'Блокировка двери снята');
    broadcastState();
    ack({ ok: true });
  });

  // Способ входа: после выбора посетитель не может его сменить или отменить
  on('auth:request', (d, ack) => {
    const method = d && d.method;
    if (method === 'none') {
      setAuth(null);
      log('auth', 'Выбор способа входа сброшен');
    } else if (AUTH_METHODS.includes(method)) {
      setAuth(method);
      log('auth', `Выбран способ входа: ${METHOD_NAMES[method]}`);
    } else {
      return ack({ ok: false, text: 'Неизвестный способ' });
    }
    broadcastState();
    ack({ ok: true });
  });

  on('auth:sticky', (d, ack) => {
    db.settings.stickyAuth = !!(d && d.on);
    saveDB();
    broadcastState();
    ack({ ok: true });
  });

  // Сообщение на весь экран киоска. seconds: 0 = пока администратор не уберёт. dismissible: можно ли закрыть с киоска.
  on('notice:send', (d, ack) => {
    const o = typeof d === 'string' ? { text: d } : d || {};
    const t = str(o.text, 300);
    if (!t) return ack({ ok: false, text: 'Пустое сообщение' });
    const sec = o.seconds === undefined ? 15 : parseInt(o.seconds, 10);
    if (!(sec >= 0 && sec <= 86400)) return ack({ ok: false, text: 'Неверное время показа' });
    const dismissible = o.dismissible === undefined ? true : !!o.dismissible;
    setNotice(t, sec, dismissible);
    log('notice', `Сообщение на весь экран: ${t}${sec ? ` (${sec} с)` : ' (пока не уберут)'}${dismissible ? '' : ', закрыть нельзя'}`);
    ack({ ok: true, delivered: !!kiosk });
  });

  on('notice:clear', (_d, ack) => {
    clearNotice('Администратор убрал сообщение с экрана');
    ack({ ok: true });
  });

  // Шаблоны быстрых сообщений
  on('replies:set', (list, ack) => {
    if (!Array.isArray(list)) return ack({ ok: false, text: 'Неверный список' });
    const clean = [...new Set(list.map((x) => str(x, 80)).filter(Boolean))].slice(0, 10);
    db.settings.quickReplies = clean;
    saveDB();
    socket.emit('settings', adminSettings());
    ack({ ok: true });
  });

  // Оформление, звук и поведение панели
  on('prefs:set', (d, ack) => {
    db.settings.prefs = cleanPrefs(d, db.settings.prefs);
    saveDB();
    broadcastState();
    ack({ ok: true });
  });
  on('prefs:reset', (_d, ack) => {
    db.settings.prefs = cleanPrefs(null, PREFS_DEFAULT);
    saveDB();
    broadcastState();
    ack({ ok: true });
  });

  // Звонки с домофона: включить или отключить
  on('calls:set', (d, ack) => {
    const on = !!(d && d.on);
    db.settings.callsEnabled = on;
    saveDB();
    log('call', on ? 'Звонки с домофона включены' : 'Звонки с домофона отключены');
    if (!on && state.call) {
      state.call = null;
      if (kiosk) kiosk.emit('call:ended', { reason: 'disabled' });
    }
    broadcastState();
    ack({ ok: true });
  });

  // Приложение для iPhone
  const appInfo = () => {
    const url = nfcBase(socket.data.origin);
    return { ok: true, key: db.settings.appKey, url, pair: `domofon://pair?u=${encodeURIComponent(url)}&k=${encodeURIComponent(db.settings.appKey)}` };
  };
  on('app:info', (_d, ack) => ack(appInfo()));
  on('app:regen', (_d, ack) => {
    db.settings.appKey = crypto.randomBytes(18).toString('base64url');
    saveDB();
    log('system', 'Ключ приложения перевыпущен');
    ack(appInfo());
  });
  on('bio:invite', (id, ack) => {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    log('card', `Выдан код привязки отпечатка для «${c.name}»`);
    ack({ ok: true, ...createBioInvite(c.id) });
  });
  on('bio:unbind', (id, ack) => {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    delete c.bio;
    saveDB();
    emitCards();
    log('card', `У карты «${c.name}» отвязан отпечаток`);
    ack({ ok: true });
  });
  on('cenroll:start', (_d, ack) => {
    startCardEnroll();
    log('card', 'Ожидание метки с телефона');
    ack({ ok: true });
  });
  on('cenroll:cancel', (_d, ack) => {
    if (endCardEnroll()) log('card', 'Ожидание метки с телефона отменено');
    ack({ ok: true });
  });

  // Регистрация билета с киоска
  on('enroll:start', (_d, ack) => {
    if (!kiosk) return ack({ ok: false, text: 'Киоск не в сети' });
    startEnroll();
    log('ticket', 'Запущена регистрация билета с киоска');
    ack({ ok: true });
  });
  on('enroll:cancel', (_d, ack) => {
    if (endEnroll()) log('ticket', 'Регистрация билета с киоска отменена');
    ack({ ok: true });
  });

  // Одноразовые коды
  on('otp:create', (d, ack) => {
    if (db.otp.length >= 10) return ack({ ok: false, text: 'Не больше 10 одноразовых кодов сразу' });
    let code;
    for (let i = 0; i < 200; i++) {
      const c = String(crypto.randomInt(0, 10000)).padStart(4, '0');
      if (c !== db.settings.code && !db.otp.some((o) => o.code === c)) { code = c; break; }
    }
    if (!code) return ack({ ok: false, text: 'Не удалось подобрать код' });
    const o = { id: crypto.randomUUID(), code, label: str(d && d.label, 40), createdAt: Date.now() };
    db.otp.unshift(o);
    saveDB();
    emitOtp();
    log('auth', `Создан одноразовый код${o.label ? ` «${o.label}»` : ''}`);
    ack({ ok: true, code });
  });
  on('otp:delete', (id, ack) => {
    const i = db.otp.findIndex((o) => o.id === id);
    if (i < 0) return ack({ ok: false, text: 'Код не найден' });
    db.otp.splice(i, 1);
    saveDB();
    emitOtp();
    ack({ ok: true });
  });

  // Вызов
  on('call:answer', (_d, ack) => {
    if (state.call) {
      state.call.answered = true;
      log('call', 'Администратор принял вызов');
      broadcastState();
    }
    ack({ ok: true });
  });

  on('call:end', (_d, ack) => {
    if (state.call) {
      state.call = null;
      log('call', 'Администратор завершил вызов');
      if (kiosk) kiosk.emit('call:ended', { reason: 'admin' });
      broadcastState();
    }
    ack({ ok: true });
  });

  // Камера (WebRTC)
  on('camera:watch', (_d, ack) => {
    if (!kiosk) return ack({ ok: false, text: 'Киоск не в сети' });
    kiosk.emit('camera:request', { adminId: socket.id });
    ack({ ok: true });
  });
  on('camera:stop', () => {
    if (kiosk) kiosk.emit('camera:release', { adminId: socket.id });
  });
  on('rtc:answer', (d) => {
    if (kiosk && d) kiosk.emit('rtc:answer', { from: socket.id, sdp: d.sdp });
  });
  on('rtc:ice', (d) => {
    if (kiosk && d) kiosk.emit('rtc:ice', { from: socket.id, candidate: d.candidate });
  });

  // ── Билеты ──
  on('ticket:add', (d, ack) => {
    const number = str(d && d.number, 64);
    if (!NUM_RE.test(number)) {
      return ack({ ok: false, text: 'Номер: 3–64 символа, латиница, цифры и знаки' });
    }
    if (db.tickets.some((t) => t.number === number)) {
      return ack({ ok: false, text: 'Билет с таким номером уже есть' });
    }
    const exp = parseExpires(d && d.expires);
    if (!exp.ok) return ack({ ok: false, text: 'Неверная дата' });
    db.tickets.unshift({
      id: crypto.randomUUID(),
      number,
      name: str(d && d.name, 60),
      maxUses: parseUses(d && d.maxUses),
      uses: 0,
      blocked: false,
      expiresAt: exp.value,
      createdAt: Date.now(),
      lastUsedAt: null,
    });
    saveDB();
    emitTickets();
    log('ticket', `Добавлен билет ${number}`);
    ack({ ok: true });
  });

  on('ticket:update', (d, ack) => {
    const t = db.tickets.find((x) => x.id === (d && d.id));
    if (!t) return ack({ ok: false, text: 'Билет не найден' });
    const exp = parseExpires(d.expires);
    if (!exp.ok) return ack({ ok: false, text: 'Неверная дата' });
    t.name = str(d.name, 60);
    t.maxUses = parseUses(d.maxUses);
    t.expiresAt = exp.value;
    saveDB();
    emitTickets();
    log('ticket', `Изменён билет ${t.number}`);
    ack({ ok: true });
  });

  on('ticket:toggle', (id, ack) => {
    const t = db.tickets.find((x) => x.id === id);
    if (!t) return ack({ ok: false, text: 'Билет не найден' });
    t.blocked = !t.blocked;
    saveDB();
    emitTickets();
    log('ticket', `Билет ${t.number} ${t.blocked ? 'заблокирован' : 'разблокирован'}`);
    ack({ ok: true });
  });

  on('ticket:reset', (id, ack) => {
    const t = db.tickets.find((x) => x.id === id);
    if (!t) return ack({ ok: false, text: 'Билет не найден' });
    t.uses = 0;
    saveDB();
    emitTickets();
    log('ticket', `Сброшены использования билета ${t.number}`);
    ack({ ok: true });
  });

  on('ticket:delete', (id, ack) => {
    const i = db.tickets.findIndex((x) => x.id === id);
    if (i < 0) return ack({ ok: false, text: 'Билет не найден' });
    const [t] = db.tickets.splice(i, 1);
    saveDB();
    emitTickets();
    log('ticket', `Удалён билет ${t.number}`);
    ack({ ok: true });
  });

  // ── NFC-карты ──
  on('card:add', (d, ack) => {
    const name = str(d && d.name, 60);
    if (!name) return ack({ ok: false, text: 'Введите имя карты' });
    const exp = parseExpires(d && d.expires);
    if (!exp.ok) return ack({ ok: false, text: 'Неверная дата' });
    const uid = normUid(d && d.uid);
    if (uid && !UID_RE.test(uid)) return ack({ ok: false, text: 'UID карты: 8, 14 или 20 символов 0-9 A-F' });
    const dup = uid && db.cards.find((c) => c.uid === uid);
    if (dup) return ack({ ok: false, text: `Эта метка уже добавлена: «${dup.name}»` });
    const card = createCard({ name, maxUses: parseUses(d && d.maxUses), expiresAt: exp.value, uid });
    ack({ ok: true, id: card.id });
  });

  on('card:update', (d, ack) => {
    const c = db.cards.find((x) => x.id === (d && d.id));
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    const name = str(d.name, 60);
    if (!name) return ack({ ok: false, text: 'Введите имя карты' });
    const exp = parseExpires(d.expires);
    if (!exp.ok) return ack({ ok: false, text: 'Неверная дата' });
    if (d && 'uid' in d) {
      const uid = normUid(d.uid);
      if (uid && !UID_RE.test(uid)) return ack({ ok: false, text: 'UID карты: 8, 14 или 20 символов 0-9 A-F' });
      const dup = uid && db.cards.find((x) => x.uid === uid && x.id !== c.id);
      if (dup) return ack({ ok: false, text: `Эта метка уже добавлена: «${dup.name}»` });
      c.uid = uid;
    }
    c.name = name;
    c.maxUses = parseUses(d.maxUses);
    c.expiresAt = exp.value;
    saveDB();
    emitCards();
    log('card', `Изменена карта «${c.name}»`);
    ack({ ok: true });
  });

  on('card:toggle', (id, ack) => {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    c.blocked = !c.blocked;
    saveDB();
    emitCards();
    log('card', `Карта «${c.name}» ${c.blocked ? 'заблокирована' : 'разблокирована'}`);
    ack({ ok: true });
  });

  on('card:reset', (id, ack) => {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    c.uses = 0;
    saveDB();
    emitCards();
    log('card', `Сброшены использования карты «${c.name}»`);
    ack({ ok: true });
  });

  // Перевыпуск ключа: старая команда в автоматизации перестанет работать
  on('card:regen', (id, ack) => {
    const c = db.cards.find((x) => x.id === id);
    if (!c) return ack({ ok: false, text: 'Карта не найдена' });
    c.token = crypto.randomBytes(18).toString('base64url');
    saveDB();
    emitCards();
    log('card', `Перевыпущен ключ карты «${c.name}»`);
    ack({ ok: true });
  });

  on('card:delete', (id, ack) => {
    const i = db.cards.findIndex((x) => x.id === id);
    if (i < 0) return ack({ ok: false, text: 'Карта не найдена' });
    const [c] = db.cards.splice(i, 1);
    saveDB();
    emitCards();
    log('card', `Удалена карта «${c.name}»`);
    ack({ ok: true });
  });

  // Настройки
  // QR-код (SVG) для панели: адрес карты для быстрой настройки iPhone
  on('qr:text', async (text, ack) => {
    const t = str(text, 500);
    if (!t) return ack({ ok: false });
    try {
      ack({ ok: true, svg: await QRCode.toString(t, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }) });
    } catch {
      ack({ ok: false });
    }
  });

  on('settings:update', (d, ack) => {
    const code = str(d && d.code, 4);
    const sec = parseInt(d && d.openSeconds, 10);
    if (!/^\d{4}$/.test(code)) return ack({ ok: false, text: 'Код должен состоять из 4 цифр' });
    if (!(sec >= 1 && sec <= 60)) return ack({ ok: false, text: 'Время открытия: от 1 до 60 секунд' });
    db.settings.code = code;
    db.settings.openSeconds = sec;
    saveDB();
    socket.emit('settings', adminSettings());
    broadcastState();
    log('system', 'Настройки обновлены');
    ack({ ok: true });
  });

  socket.on('disconnect', () => {
    if (kiosk) kiosk.emit('camera:release', { adminId: socket.id });
  });
}

// ───────────────────────── Запуск ─────────────────────────
// Свой сертификат (например, от mkcert): SSL_CERT и SSL_KEY в .env, пути от папки проекта
const CUSTOM_CERT = !!(process.env.SSL_CERT || process.env.SSL_KEY);

async function getCert() {
  if (CUSTOM_CERT) {
    if (!process.env.SSL_CERT || !process.env.SSL_KEY) {
      throw new Error('Задайте оба параметра в .env: SSL_CERT и SSL_KEY');
    }
    try {
      return {
        cert: fs.readFileSync(path.resolve(ROOT, process.env.SSL_CERT)),
        key: fs.readFileSync(path.resolve(ROOT, process.env.SSL_KEY)),
      };
    } catch (e) {
      throw new Error(`Не удалось прочитать сертификат: ${e.message}`);
    }
  }

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const keyF = path.join(DATA_DIR, 'key.pem');
  const certF = path.join(DATA_DIR, 'cert.pem');
  const ipF = path.join(DATA_DIR, 'cert-ip.txt');
  const ip = lanIP();

  if (fs.existsSync(keyF) && fs.existsSync(certF) && fs.existsSync(ipF) && fs.readFileSync(ipF, 'utf8') === ip) {
    return { key: fs.readFileSync(keyF), cert: fs.readFileSync(certF) };
  }

  const selfsigned = require('selfsigned');
  const pems = await Promise.resolve(
    selfsigned.generate([{ name: 'commonName', value: 'domofon.local' }], {
      days: 3650,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        {
          name: 'subjectAltName',
          altNames: [
            { type: 2, value: 'localhost' },
            { type: 7, ip: '127.0.0.1' },
            { type: 7, ip },
          ],
        },
      ],
    })
  );
  fs.writeFileSync(keyF, pems.private);
  fs.writeFileSync(certF, pems.cert);
  fs.writeFileSync(ipF, ip);
  return { key: pems.private, cert: pems.cert };
}

// Отдельный HTTP-сервер только для NFC
function startNfcHttp() {
  const nfcApp = express();
  nfcApp.disable('x-powered-by');
  if (TRUST_PROXY) nfcApp.set('trust proxy', true);
  nfcApp.use(express.json({ limit: '10kb' }));
  nfcApp.post('/api/nfc/:token', nfcHandler);
  nfcApp.get('/api/nfc/:token', nfcGet);
  registerAppApi(nfcApp);
  const srv = http.createServer(nfcApp);
  srv.on('error', (e) => console.error(`NFC-порт ${NFC_HTTP_PORT} недоступен:`, e.message));
  srv.listen(NFC_HTTP_PORT, '0.0.0.0');
}

async function main() {
  const server = USE_HTTPS ? https.createServer(await getCert(), app) : http.createServer(app);
  io = new Server(server, { maxHttpBufferSize: 1e6 });

  io.use((socket, next) => {
    const a = socket.handshake.auth || {};
    if (a.role === 'admin') {
      const h = socket.handshake;
      const ip = clientIp({ socket: { remoteAddress: h.address }, headers: h.headers, ip: h.address });
      // считаем только неверные пароли: обычные переподключения панели не должны её выкидывать
      if (over('admin-login', ip, 10)) return next(new Error('rate'));
      if (safeEqual(a.password || '', ADMIN_PASSWORD)) {
        socket.data.role = 'admin';
        socket.data.origin = str(a.origin, 200);
        return next();
      }
      hit('admin-login', ip, 10);
      return next(new Error('unauthorized'));
    }
    if (a.role === 'kiosk') {
      if (KIOSK_KEY && !safeEqual(a.key || '', KIOSK_KEY)) return next(new Error('unauthorized'));
      socket.data.role = 'kiosk';
      return next();
    }
    next(new Error('unauthorized'));
  });

  io.on('connection', (socket) => {
    if (socket.data.role === 'admin') setupAdmin(socket);
    else setupKiosk(socket);
  });

  server.on('error', (e) => {
    console.error(`Не удалось запустить сервер на порту ${PORT}: ${e.message}`);
    tell({ type: 'error', code: e.code || 'ERR', message: e.message, port: PORT });
    process.exit(2);
  });

  server.listen(PORT, '0.0.0.0', () => {
    const proto = USE_HTTPS ? 'https' : 'http';
    const ip = lanIP();
    tell({
      type: 'ready',
      port: PORT,
      https: USE_HTTPS,
      lan: ip,
      nfcPort: USE_HTTPS && NFC_HTTP_PORT ? NFC_HTTP_PORT : 0,
      customCert: CUSTOM_CERT,
      dataDir: DATA_DIR,
    });
    console.log('\n  Домофон запущен\n');
    console.log(`  Киоск (планшет у двери):  ${proto}://${ip}:${PORT}/`);
    console.log(`  Панель администратора:    ${proto}://localhost:${PORT}/admin`);
    console.log(`  Пароль администратора:    ${ADMIN_PASSWORD === 'admin' ? 'admin (смените в .env!)' : '(из .env)'}`);
    if (USE_HTTPS && NFC_HTTP_PORT) console.log(`  NFC (HTTP для Команд iOS): http://${ip}:${NFC_HTTP_PORT}/api/nfc/…`);
    if (USE_HTTPS && !CUSTOM_CERT) console.log('\n  Сертификат самоподписанный: при первом открытии подтвердите исключение в браузере.');
    if (USE_HTTPS && CUSTOM_CERT) console.log(`\n  Используется свой сертификат: ${process.env.SSL_CERT}`);
    console.log('');
  });

  if (USE_HTTPS && NFC_HTTP_PORT) startNfcHttp();
}

main().catch((e) => {
  console.error(e);
  tell({ type: 'error', code: 'START', message: e && e.message ? e.message : String(e) });
  process.exit(1);
});
