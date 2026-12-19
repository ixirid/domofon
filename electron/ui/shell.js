'use strict';
const $ = (id) => document.getElementById(id);
const D = window.desktop;
const views = ['vSetup', 'vLoad', 'vError'];
const show = (id) => views.forEach((v) => { $(v).hidden = v !== id; });

let chosen = '';
let inspectTimer = null;

async function setDir(dir) {
  chosen = dir;
  $('dirInput').value = dir;
  document.querySelectorAll('.opt').forEach((o) => o.classList.toggle('on', o.dataset.dir === dir));
  const hint = $('dirHint');
  hint.className = 'hint';
  if (!dir) { hint.textContent = ''; return; }
  const r = await D.setup_inspect(dir);
  if (dir !== chosen) return; // успели выбрать другую
  if (!r.writable) { hint.className = 'hint warn'; hint.textContent = 'В эту папку нельзя записывать. Выберите другую.'; }
  else if (r.hasDb || r.hasConfig) hint.textContent = 'Здесь уже есть данные домофона: они будут подключены, ничего не потеряется.';
  else if (r.exists && !r.empty) { hint.className = 'hint warn'; hint.textContent = 'Папка не пустая. Лучше создать для программы отдельную.'; }
  else hint.textContent = r.exists ? 'Папка пустая, подходит.' : 'Папка будет создана.';
}

async function initSetup() {
  show('vSetup');
  const sug = await D.setup_suggest();
  $('dirOpts').innerHTML = '';
  for (const s of sug) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'opt'; b.dataset.dir = s.dir;
    const t = document.createElement('b'); t.textContent = s.label;
    const p = document.createElement('span'); p.textContent = s.dir;
    b.append(t, p);
    b.onclick = () => setDir(s.dir);
    $('dirOpts').append(b);
  }
  $('pwInput').value = await D.setup_password();
  if (sug[0]) setDir(sug[0].dir);
}

$('dirBrowse').onclick = async () => {
  const d = await D.setup_pick();
  if (d) setDir(d);
};
$('dirInput').oninput = () => {
  clearTimeout(inspectTimer);
  inspectTimer = setTimeout(() => setDir($('dirInput').value.trim()), 350);
};
$('pwGen').onclick = async () => { $('pwInput').value = await D.setup_password(); };
$('setupGo').onclick = async () => {
  $('setupErr').textContent = '';
  const btn = $('setupGo');
  btn.disabled = true;
  const r = await D.setup_finish({ dir: $('dirInput').value.trim(), password: $('pwInput').value });
  btn.disabled = false;
  if (!r.ok) $('setupErr').textContent = r.error;
};

async function showError(st) {
  show('vError');
  $('errTitle').textContent = st.title || 'Не удалось запустить сервер';
  $('errText').textContent = st.message || '';
  $('errPort').hidden = !st.canPort;
  const lines = await D.shell_logs();
  $('errLog').textContent = lines.length ? lines.join('\n') : 'Журнал пуст';
  $('errLog').style.display = lines.length ? '' : 'none';
}

$('errRetry').onclick = () => D.shell_retry({});
$('errPort').onclick = () => D.shell_retry({ freePort: true });
$('errDir').onclick = () => D.shell_changeDir();
$('errQuit').onclick = () => D.shell_quit();

function apply(st) {
  if (st.view === 'setup') initSetup();
  else if (st.view === 'error') showError(st);
  else { show('vLoad'); if (st.text) $('loadText').textContent = st.text; }
}

D.on('server:status', apply);
D.shell_state().then(apply);
