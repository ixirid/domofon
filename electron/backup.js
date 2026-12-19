'use strict';
// Резервные копии базы (db.json). Без зависимости от Electron.

const fs = require('fs');
const path = require('path');

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;

const dirOf = (dataDir) => path.join(dataDir, 'backups');
const NAME_RE = /^(db|before-restore)-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/;

function list(dataDir) {
  const dir = dirOf(dataDir);
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter((n) => NAME_RE.test(n))
    .map((n) => {
      const st = fs.statSync(path.join(dir, n));
      return { name: n, file: path.join(dir, n), size: st.size, time: st.mtimeMs, auto: n.startsWith('db-') };
    })
    .sort((a, b) => b.time - a.time || (a.name < b.name ? 1 : -1));
}

// Копия базы. Возвращает { ok, file } или { ok:false, error }
function create(dataDir, now = new Date()) {
  const src = path.join(dataDir, 'db.json');
  if (!fs.existsSync(src)) return { ok: false, error: 'База ещё не создана: сделайте любое действие в панели' };
  try {
    JSON.parse(fs.readFileSync(src, 'utf8'));
  } catch {
    return { ok: false, error: 'Файл базы повреждён, копия не сделана' };
  }
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `db-${stamp(now)}.json`);
  if (fs.existsSync(file)) return { ok: true, file, same: true };
  fs.copyFileSync(src, file);
  return { ok: true, file };
}

// Оставляет keep свежих автоматических копий. Копии «перед восстановлением» не трогает.
function prune(dataDir, keep) {
  const autos = list(dataDir).filter((b) => b.auto);
  let removed = 0;
  for (const b of autos.slice(Math.max(1, keep))) {
    try { fs.unlinkSync(b.file); removed++; } catch { /* занят */ }
  }
  return removed;
}

// Сделана ли уже копия сегодня (для ежедневного резервирования)
function hasToday(dataDir, now = new Date()) {
  const prefix = `db-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_`;
  return list(dataDir).some((b) => b.name.startsWith(prefix));
}

// Восстановление: текущая база сохраняется как before-restore-…, затем заменяется выбранной копией.
// Сервер при этом должен быть остановлен.
function check(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!j || typeof j !== 'object' || !Array.isArray(j.tickets)) throw new Error('не база домофона');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Файл не подходит: ${e.message}` };
  }
}

function restore(dataDir, file) {
  const chk = check(file);
  if (!chk.ok) return chk;
  const data = fs.readFileSync(file, 'utf8');
  const cur = path.join(dataDir, 'db.json');
  const dir = dirOf(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  let saved = null;
  if (fs.existsSync(cur)) {
    saved = path.join(dir, `before-restore-${stamp()}.json`);
    fs.copyFileSync(cur, saved);
  }
  const tmp = `${cur}.restore.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, cur);
  return { ok: true, savedAs: saved };
}

module.exports = { check, list, create, prune, hasToday, restore, dirOf, stamp };
