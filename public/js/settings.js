/* Окно настроек: оформление, звуки, поведение панели и (в программе для Windows) параметры сервера. */
(() => {
  'use strict';
  const { $, $$ } = UI;
  const A = () => window.Admin;
  const D = window.desktop || null;
  let lastEdit = 0;
  let timer = null;
  const pending = {};

  // ───── разделы ─────
  function showSection(name) {
    $$('.set-nav [data-sec]').forEach((b) => { const on = b.dataset.sec === name; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    $$('.set-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
    if (name === 'program') loadProgram();
    $('.set-body').scrollTop = 0;
  }
  $$('.set-nav [data-sec]').forEach((b) => b.addEventListener('click', () => showSection(b.dataset.sec)));
  $('#btnSettings').addEventListener('click', () => { syncAll(); if (!$('.set-nav .on')) showSection('appearance'); });

  // ───── палитры ─────
  const grid = $('#presetGrid');
  function buildPresets() {
    const P = Theme.PRESETS;
    grid.innerHTML = Object.keys(P).map((k) => {
      const p = Theme.palette(P[k].h, P[k].s);
      return `<button type="button" class="preset" data-preset="${k}" aria-pressed="false"><i style="background:${p['--grad']}"></i>${P[k].name}</button>`;
    }).join('') + `<button type="button" class="preset" data-preset="custom" aria-pressed="false"><i style="background:conic-gradient(from 0deg, hsl(0 42% 52%), hsl(60 42% 52%), hsl(120 42% 52%), hsl(180 42% 52%), hsl(240 42% 52%), hsl(300 42% 52%), hsl(360 42% 52%))"></i>Свой цвет</button>`;
  }
  buildPresets();
  grid.addEventListener('click', (e) => {
    const b = e.target.closest('[data-preset]');
    if (!b) return;
    const k = b.dataset.preset;
    if (k === 'custom') {
      const cur = Theme.base(Theme.clean(get('appearance')));
      set('appearance', { preset: 'custom', hue: cur.h, sat: cur.s });
    } else set('appearance', { preset: k });
    syncAll();
  });

  // ───── сохранение настроек панели ─────
  const get = (g) => (A().prefs && A().prefs[g]) || {};
  function set(group, obj) {
    const cur = A().prefs;
    cur[group] = { ...(cur[group] || {}), ...obj };
    pending[group] = { ...(pending[group] || {}), ...obj };
    lastEdit = Date.now();
    if (group === 'appearance') Theme.apply(cur.appearance);
    clearTimeout(timer);
    timer = setTimeout(flush, 350);
  }
  function flush() {
    const data = { ...pending };
    for (const k in pending) delete pending[k];
    if (Object.keys(data).length) A().socket.emit('prefs:set', data, A().ackToast());
  }

  // ───── связывание полей ─────
  function readValue(el) {
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'range' || el.type === 'number') return Number(el.value);
    return el.value;
  }
  $$('[data-pref]').forEach((el) => {
    const [g, k] = el.dataset.pref.split('.');
    if (el.dataset.kind === 'seg') {
      el.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-v]');
        if (!b) return;
        set(g, { [k]: b.dataset.v });
        syncAll();
      });
      return;
    }
    el.addEventListener(el.type === 'range' || el.type === 'text' ? 'input' : 'change', () => {
      const v = readValue(el);
      set(g, { [k]: v });
      if (el.type === 'range') showOut(el);
      if (g === 'appearance' && (k === 'hue' || k === 'sat') && get('appearance').preset !== 'custom') { set('appearance', { preset: 'custom' }); syncAll(); }
      if (k === 'ring' || k === 'tone' || k === 'volume') { /* предпросмотр по кнопке */ }
      if (k === 'call' || k === 'denied') { if (v) askNotify(); }
    });
  });

  function showOut(el) {
    const prev = el.previousElementSibling;
    const out = (prev && prev.tagName === 'LABEL' && prev.querySelector('output')) || (el.parentElement.classList.contains('rng') && el.parentElement.querySelector('output'));
    if (!out) return;
    const k = el.dataset.pref.split('.')[1];
    out.textContent = k === 'font' || k === 'glass' || k === 'volume' ? `${el.value}%` : (k === 'hue' ? `${el.value}°` : el.value);
  }

  function syncAll() {
    if (!window.Admin || !A().prefs) return;
    $$('[data-pref]').forEach((el) => {
      const [g, k] = el.dataset.pref.split('.');
      const v = get(g)[k];
      if (v === undefined) return;
      if (el.dataset.kind === 'seg') $$('button[data-v]', el).forEach((b) => b.classList.toggle('on', b.dataset.v === String(v)));
      else if (el.type === 'checkbox') el.checked = !!v;
      else { el.value = v; if (el.type === 'range') showOut(el); }
    });
    const ap = Theme.clean(get('appearance'));
    $$('.preset', grid).forEach((b) => { const on = b.dataset.preset === ap.preset; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    $('#customBox').hidden = ap.preset !== 'custom';
  }
  document.addEventListener('prefs', () => { if (Date.now() - lastEdit > 900) syncAll(); });

  $('#appReset').addEventListener('click', async () => {
    const ok = await UI.confirm('Цвета, фон и размеры вернутся к стандартным. Остальные настройки не изменятся.', { title: 'Сбросить оформление?', ok: 'Сбросить', danger: false });
    if (!ok) return;
    const d = Theme.DEFAULTS;
    set('appearance', { ...d });
    syncAll();
  });
  $('#panelReset').addEventListener('click', async () => {
    const ok = await UI.confirm('Оформление, звуки и поведение панели вернутся к стандартным.', { title: 'Сбросить все настройки панели?', ok: 'Сбросить', danger: false });
    if (!ok) return;
    A().socket.emit('prefs:reset', {}, (r) => { A().ackToast('Настройки сброшены')(r); });
  });

  $('#tonePlay').addEventListener('click', () => {
    A().ensureAudio();
    A().playTone(get('sounds').tone || 'soft', get('sounds').volume ?? 70);
  });

  function askNotify() {
    try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch {}
  }
  (function noteStatus() {
    const n = $('#notifyNote');
    try {
      if (!('Notification' in window)) n.textContent = 'Этот браузер не поддерживает уведомления.';
      else if (Notification.permission === 'denied') n.textContent = 'Уведомления запрещены в браузере. Разрешите их для этого сайта в его настройках.';
    } catch {}
  })();

  // ═════════ Программа (Windows) ═════════
  if (!D || !D.app_get) return;
  $('#navProgram').hidden = false;
  $$('.desk-only').forEach((e) => { e.hidden = false; });

  let snap = null;
  const val = (id) => $(id).value;
  function clearErrors() { $$('[data-err]').forEach((e) => { e.textContent = ''; }); $('#pGlobalErr').textContent = ''; }

  const fmtSize = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);
  const fmtT = (t) => new Date(t).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });

  function renderBackups(list) {
    $('#bkList').innerHTML = list.length
      ? list.map((b) => `<div class="bk"><span>${fmtT(b.time)} <small>${b.auto ? 'авто' : 'перед восстановлением'} · ${fmtSize(b.size)}</small></span><button class="btn sm" data-restore="${A().esc(b.name)}" type="button">Восстановить</button></div>`).join('')
      : '<div class="small-note">Копий пока нет.</div>';
  }

  function renderTunnel(t) {
    const chip = $('#pTunnelChip');
    const map = { off: ['', 'Выключен'], starting: ['warn', 'Подключаюсь…'], on: ['good', 'Работает'], error: ['bad', 'Ошибка'] };
    const [cls, text] = map[t.state] || map.off;
    chip.className = 'chip ' + cls;
    chip.querySelector('b').textContent = text;
    $('#pTunnelUrl').hidden = $('#pTunnelCopy').hidden = !t.url;
    $('#pTunnelUrl').value = t.url || '';
    $('#pTunnelBtn').textContent = t.state === 'off' || t.state === 'error' ? 'Включить' : 'Выключить';
    $('#pTunnelNote').textContent = t.error || 'Туннель Cloudflare даёт настоящий https-адрес без предупреждений браузера и работает из любой сети. Адрес меняется при каждом включении. Панель при этом доступна из интернета: используйте надёжный пароль и ключ киоска.';
    $('#pTunnelNote').style.color = t.error ? 'var(--err)' : '';
  }

  function fillProgram(s) {
    snap = s;
    const c = s.config;
    $('#pDataDir').textContent = s.dataDir;
    $('#pTray').checked = c.minimizeToTray;
    $('#pHidden').checked = c.startHidden;
    $('#pAuto').checked = c.autostart;
    $('#pTunnelAuto').checked = c.tunnelAuto;
    $('#pPass').value = c.adminPassword;
    $('#pKey').value = c.kioskKey;
    $('#pPort').value = c.port;
    $('#pHttps').value = c.httpsMode;
    $('#pCert').value = c.sslCert;
    $('#pKeyFile').value = c.sslKey;
    $('#pCertBox').hidden = c.httpsMode !== 'custom';
    $('#pNfc').value = c.nfcPort;
    $('#pRelay').value = c.relayUrl;
    $('#pProxy').checked = c.trustProxy;
    $('#pBkAuto').checked = c.backupAuto;
    $('#pBkKeep').value = c.backupKeep;
    $('#pVer').textContent = `Версия ${s.version}${s.portable ? ', портативная' : ''}. Данные: ${s.dataDir}`;
    renderBackups(s.backups || []);
    renderTunnel(s.tunnel || { state: 'off' });
    $('#pTunnelBtn').disabled = !s.hasTunnelBinary && (s.tunnel || {}).state === 'off';
    if (!s.hasTunnelBinary) $('#pTunnelNote').textContent = 'Файл cloudflared не найден рядом с программой. В готовой сборке с GitHub он уже внутри; при запуске из исходников положите cloudflared.exe в папку bin.';
  }

  async function loadProgram() {
    const s = await D.app_get();
    if (s && s.ok) fillProgram(s);
  }

  $('#pHttps').addEventListener('change', () => { $('#pCertBox').hidden = val('#pHttps') !== 'custom'; });
  $('#pPassShow').addEventListener('click', () => { const i = $('#pPass'); i.type = i.type === 'password' ? 'text' : 'password'; });
  $('#pPassGen').addEventListener('click', async () => { const r = await D.setup_password(); $('#pPass').value = r; $('#pPass').type = 'text'; });
  $('#pCertPick').addEventListener('click', async () => { const f = await D.app_pickFile({ title: 'Сертификат', filters: [{ name: 'Сертификат', extensions: ['crt', 'pem', 'cer'] }] }); if (f) $('#pCert').value = f; });
  $('#pKeyPick').addEventListener('click', async () => { const f = await D.app_pickFile({ title: 'Закрытый ключ', filters: [{ name: 'Ключ', extensions: ['key', 'pem'] }] }); if (f) $('#pKeyFile').value = f; });
  $('#pOpenDir').addEventListener('click', () => D.app_openDir());
  $('#mnData').addEventListener('click', () => D.app_openDir());

  $('#pSave').addEventListener('click', async () => {
    clearErrors();
    const btn = $('#pSave');
    const oldPass = snap && snap.config.adminPassword;
    const patch = {
      port: val('#pPort'), httpsMode: val('#pHttps'), sslCert: val('#pCert'), sslKey: val('#pKeyFile'),
      adminPassword: val('#pPass'), kioskKey: val('#pKey').trim(), relayUrl: val('#pRelay').trim(), nfcPort: val('#pNfc'),
      trustProxy: $('#pProxy').checked, minimizeToTray: $('#pTray').checked, startHidden: $('#pHidden').checked,
      autostart: $('#pAuto').checked, tunnelAuto: $('#pTunnelAuto').checked, backupAuto: $('#pBkAuto').checked, backupKeep: val('#pBkKeep'),
    };
    btn.disabled = true;
    btn.textContent = 'Применяю…';
    const r = await D.app_save(patch);
    btn.disabled = false;
    btn.textContent = 'Сохранить и применить';
    if (!r.ok) {
      const errs = r.errors || { _: r.error || 'Не удалось сохранить' };
      let shown = false;
      for (const k in errs) { const el = document.querySelector(`[data-err="${k}"]`); if (el) { el.textContent = errs[k]; shown = true; } }
      if (!shown || errs._) $('#pGlobalErr').textContent = errs._ || Object.values(errs).join('. ');
      A().toast('Проверьте поля с ошибками', 'err');
      return;
    }
    fillProgram(r);
    A().toast(r.restarted ? 'Сохранено, сервер перезапущен' : 'Сохранено');
    if (r.restarted && patch.adminPassword !== oldPass) {
      try { sessionStorage.setItem('adminPw', patch.adminPassword); } catch {}
      setTimeout(() => location.reload(), 900);
    }
  });

  $('#pRestart').addEventListener('click', async () => {
    const r = await D.app_restart();
    A().toast(r.ok ? 'Сервер перезапущен' : r.error || 'Не удалось', r.ok ? undefined : 'err');
  });
  $('#pQuit').addEventListener('click', async () => {
    const ok = await UI.confirm('Сервер остановится: киоск потеряет связь и дверь перестанет открываться по коду.', { title: 'Выйти из программы?', ok: 'Выйти' });
    if (ok) D.app_quit();
  });

  // перенос папки
  $('#pMoveDir').addEventListener('click', async () => {
    const dir = await D.app_pickDir();
    if (!dir) return;
    let r = await D.app_moveData({ dir });
    if (!r.ok && r.exists) {
      const use = await UI.confirm(`В папке ${dir} уже есть данные домофона. Подключить их вместо текущих? Текущие данные останутся на месте.`, { title: 'Папка уже используется', ok: 'Подключить', danger: false });
      if (!use) return;
      r = await D.app_moveData({ dir, mode: 'use' });
    }
    if (!r.ok) A().toast(r.error || 'Не удалось перенести', 'err');
  });

  // туннель
  $('#pTunnelBtn').addEventListener('click', async () => {
    const t = (snap && snap.tunnel) || { state: 'off' };
    const r = await D.tunnel_set(t.state === 'off' || t.state === 'error');
    if (r && r.state) renderTunnel(r);
  });
  $('#pTunnelCopy').addEventListener('click', () => A().copyText($('#pTunnelUrl')));
  D.on('tunnel:change', (t) => { if (snap) snap.tunnel = t; renderTunnel(t); });

  // копии
  $('#bkCreate').addEventListener('click', async () => {
    const r = await D.backup_create();
    A().toast(r.ok ? 'Копия создана' : r.error || 'Не удалось', r.ok ? undefined : 'err');
    const l = await D.backup_list();
    if (l.ok) renderBackups(l.backups);
  });
  $('#bkFile').addEventListener('click', async () => {
    const ok = await UI.confirm('Текущая база будет заменена выбранным файлом. Перед этим она сохранится в резервную копию.', { title: 'Восстановить из файла?', ok: 'Выбрать файл', danger: false });
    if (!ok) return;
    const r = await D.backup_pickRestore();
    if (!r.ok && !r.canceled) A().toast(r.error || 'Не удалось', 'err');
  });
  $('#bkList').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-restore]');
    if (!b) return;
    const ok = await UI.confirm('Текущая база будет заменена этой копией. Перед этим она сохранится отдельно.', { title: 'Восстановить базу?', ok: 'Восстановить', danger: false });
    if (!ok) return;
    const r = await D.backup_restore(b.dataset.restore);
    if (!r.ok) A().toast(r.error || 'Не удалось', 'err');
  });

  // журнал сервера
  async function openLogs() {
    const lines = await D.app_logs();
    $('#srvLog').textContent = Array.isArray(lines) && lines.length ? lines.join('\n') : 'Журнал пуст';
    UI.openModal('logModal');
    const el = $('#srvLog'); el.scrollTop = el.scrollHeight;
  }
  $('#mnLogs').addEventListener('click', openLogs);
  $('#srvLogOpen').addEventListener('click', () => D.app_openLogs());
})();
