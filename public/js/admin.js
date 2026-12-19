(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };

  const METHOD_NAMES = { code: 'ввод кода', ticket: 'билет (камера киоска)', qr: 'QR и телефон', nfc: 'NFC-карта' };

  const mem = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch {} },
    del(k) { try { sessionStorage.removeItem(k); } catch {} },
  };

  let socket = null;
  let state = { call: null, lockdown: false, doorOpen: false, kioskOnline: false, authRequest: null, stickyAuth: false, callsEnabled: true, enroll: false, cardEnroll: false, notice: null };
  let otp = [];
  let quickReplies = [];
  let tickets = [];
  let cards = [];
  let logs = [];
  let stats = { entries: 0, denied: 0, calls: 0 };
  let nfcBase = '';
  let baseUrl = '';
  let keyRequired = false;
  let prefs = (window.Theme ? { appearance: Theme.DEFAULTS } : {});
  const P = (g, k, d) => { const x = prefs && prefs[g]; return x && x[k] !== undefined ? x[k] : d; };
  let tab = 'ticket';
  let editingTicket = null;
  let editingCard = null;
  let nfcCardId = null;

  // камера
  let pc = null;
  let pendingIce = [];
  let camMode = 'off'; // off | connecting | live
  let autoCam = false;

  // звук вызова
  let audioCtx = null;
  let ringTimer = null;
  const baseTitle = document.title;

  // ───────────── уведомления ─────────────
  let toastTimer;
  function toast(msg, kind) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (kind === 'err' ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
  }
  const ackToast = (okMsg) => (res) => {
    if (res && res.ok) { if (okMsg) toast(okMsg); }
    else toast((res && res.text) || 'Ошибка', 'err');
  };

  // ───────────── вход ─────────────
  function showLogin(err) {
    $('#login').hidden = false;
    $('#app').hidden = true;
    $('#loginErr').textContent = err || '';
  }

  $('#loginForm').addEventListener('submit', (e) => {
    e.preventDefault();
    ensureAudio();
    connect($('#pw').value);
  });
  $('#btnLogout').addEventListener('click', () => {
    mem.del('adminPw');
    if (socket) socket.disconnect();
    closePc();
    stopRing();
    $('#pw').value = '';
    showLogin('');
  });

  function connect(pw) {
    if (socket) socket.disconnect();
    socket = io({ auth: { role: 'admin', password: pw, origin: location.origin } });

    socket.on('connect', () => {
      mem.set('adminPw', pw);
      setChip('#chipConn', 'good', 'На связи');
    });
    socket.on('disconnect', () => setChip('#chipConn', 'bad', 'Нет связи'));
    socket.on('connect_error', (err) => {
      if (err.message === 'unauthorized' || err.message === 'rate') {
        mem.del('adminPw');
        socket.disconnect();
        showLogin(err.message === 'rate' ? 'Слишком много попыток, подождите минуту' : 'Неверный пароль');
      } else {
        setChip('#chipConn', 'bad', 'Нет связи');
      }
    });

    socket.on('init', (d) => {
      state = d.state;
      applyPrefs(state.prefs);
      tickets = d.tickets;
      cards = d.cards || [];
      otp = d.otp || [];
      logs = d.logs;
      stats = d.stats || stats;
      nfcBase = d.nfcBase || location.origin;
      baseUrl = d.base || location.origin;
      keyRequired = !!d.keyRequired;
      $('#login').hidden = true;
      $('#app').hidden = false;
      fillSettings(d.settings);
      renderAll();
      if (state.call) onCallStart();
    });
    socket.on('state', onState);
    socket.on('tickets', (t) => { tickets = t; renderPasses(); renderStats(); });
    socket.on('cards', (c) => { cards = c; renderPasses(); renderStats(); if (nfcCardId) refreshNfcModal(); if (bioCard) bioRender(); });
    socket.on('stats', (s) => { stats = s; renderStats(); });
    socket.on('settings', fillSettings);
    socket.on('otp', (list) => { otp = list; renderOtp(); });
    socket.on('enroll:value', onEnrollValue);
    socket.on('cenroll:value', ({ uid, name }) => {
      $('#cUid').value = uid.replace(/(..)(?=.)/g, '$1:');
      if (name && !$('#cName').value) $('#cName').value = name;
      $('.num-wrap:has(#cUid)').classList.add('flash');
      setTimeout(() => $('.num-wrap:has(#cUid)').classList.remove('flash'), 1500);
      toast('Метка считана. Введите имя и нажмите «Добавить карту»');
      $('#cName').focus();
    });
    socket.on('cenroll:status', ({ name }) => toast(`Эта метка уже добавлена: «${name}»`, 'err'));
    socket.on('cenroll:end', () => toast('Время ожидания метки вышло', 'err'));
    socket.on('bio:bound', ({ id, name }) => {
      toast(`Отпечаток привязан к карте «${name}»`);
      if (bioCard === id) UI.closeModal('bioModal');
    });
    socket.on('enroll:status', ({ kind, value }) => {
      if (kind === 'exists') toast(`Билет ${value || ''} уже есть в системе. Покажите другой`, 'err');
      else toast('Код на билете не подходит как номер. Покажите другой', 'err');
    });
    socket.on('enroll:end', ({ reason }) => {
      toast(reason === 'offline' ? 'Киоск отключился, регистрация билета остановлена' : 'Время ожидания билета вышло', 'err');
    });
    socket.on('log', (e) => {
      if (e.type === 'deny' && P('notify', 'denied', false)) notify('Отказ во входе', e.text, 'deny');
      logs.push(e); if (logs.length > 300) logs.shift(); renderLogs(); });

    socket.on('rtc:offer', onOffer);
    socket.on('rtc:ice', onIce);
    socket.on('camera:error', ({ message }) => {
      toast(message || 'Ошибка камеры', 'err');
      closePc();
      setCam('off', message || 'Камера недоступна');
    });
    socket.on('camera:ended', () => {
      closePc();
      setCam('off');
    });
  }

  const savedPw = mem.get('adminPw');
  if (savedPw) connect(savedPw);
  else if (window.desktop && window.desktop.app_credentials) {
    // в программе для Windows пароль известен, входим сами
    window.desktop.app_credentials().then((r) => { if (r && r.password) connect(r.password); else showLogin(''); }).catch(() => showLogin(''));
  } else showLogin('');

  // ───────────── состояние ─────────────
  function setChip(sel, cls, text) {
    const c = $(sel);
    c.className = 'chip ' + cls;
    c.querySelector('b').textContent = text;
  }

  function onState(s) {
    const had = !!state.call;
    state = s;
    if (JSON.stringify(s.prefs) !== JSON.stringify(prefs)) applyPrefs(s.prefs);
    const has = !!s.call;
    if (!had && has) onCallStart();
    if (had && !has) {
      stopRing();
      if (autoCam) stopWatch();
    }
    if (has && s.call.answered) stopRing();
    renderState();
  }

  function onCallStart() {
    startRing();
    if (P('notify', 'call', true)) notify('Входящий вызов', 'С домофона звонит посетитель', 'call');
    if (camMode === 'off' && P('panel', 'autoCamera', true)) watch(true);
  }

  function applyPrefs(p) {
    if (!p) return;
    prefs = p;
    if (window.Theme) Theme.apply(p.appearance);
    $('#kbdHint').hidden = !P('panel', 'hotkeys', true);
    document.dispatchEvent(new CustomEvent('prefs', { detail: p }));
  }

  function renderAll() {
    renderState();
    renderStats();
    renderPasses();
    renderLogs();
    renderOtp();
    renderReplies();
  }

  function renderState() {
    setChip('#chipKiosk', state.kioskOnline ? 'good' : 'bad', state.kioskOnline ? 'Киоск онлайн' : 'Киоск не в сети');
    if (state.lockdown) setChip('#chipDoor', 'bad', 'Заблокирована');
    else if (state.doorOpen) setChip('#chipDoor', 'good', 'Открыта');
    else setChip('#chipDoor', '', 'Закрыта');

    $('#lockText').textContent = state.lockdown ? 'Разблокировать дверь' : 'Заблокировать дверь';
    $('#btnLock').classList.toggle('danger', !state.lockdown);
    $('#btnLock').classList.toggle('primary', state.lockdown);

    $('#btnCamOn').disabled = !state.kioskOnline;
    $('#tScan').disabled = !state.kioskOnline && !state.enroll;

    // звонки
    $('#callsOn').checked = state.callsEnabled !== false;
    $('#callsOnText').textContent = state.callsEnabled !== false ? 'Посетитель может звонить администратору' : 'Звонки отключены, кнопка на киоске недоступна';

    // регистрация билета с киоска
    $('#enrollBanner').hidden = !state.enroll;
    $('#tScan').textContent = state.enroll ? 'Ждём…' : 'С киоска';
    $('#cEnrollBanner').hidden = !state.cardEnroll;
    $('#cScan').textContent = state.cardEnroll ? 'Ждём…' : 'С телефона';

    // сообщение на экране
    $('#noticeClear').hidden = !state.notice;
    $('#noticeDot').hidden = $('#noticeBadge').hidden = !state.notice;
    const n = state.notice;
    $('#noticeNote').innerHTML = n
      ? `Сейчас на экране: <b>«${esc(n.text)}»</b>${n.left === null ? ', пока вы не уберёте' : ''}${n.dismissible ? '' : ', закрыть с киоска нельзя'}`
      : state.kioskOnline ? '' : 'Киоск не в сети: сообщение появится, когда он подключится';

    const m = state.authRequest && state.authRequest.method;
    $$('.method').forEach((b) => b.classList.toggle('active', b.dataset.method === m));
    $('#reqNone').disabled = !m;
    $('#sticky').checked = !!state.stickyAuth;
    $('#reqNote').innerHTML = m
      ? `Посетитель видит только: <b>${esc(METHOD_NAMES[m] || m)}</b>`
      : 'Способ не выбран: посетитель выбирает сам';

    const banner = $('#callBanner');
    banner.hidden = !state.call;
    if (state.call) {
      const a = state.call.answered;
      banner.classList.toggle('answered', a);
      $('#callText').textContent = a ? 'Разговор с посетителем' : 'Входящий вызов с домофона';
      $('#btnAnswer').hidden = a;
    }
    document.title = state.call && !state.call.answered ? 'ВЫЗОВ! — ' + baseTitle : baseTitle;
  }

  function passProblem(p) {
    if (p.blocked) return 'blocked';
    if (p.expiresAt && Date.now() > p.expiresAt) return 'expired';
    if (p.maxUses > 0 && p.uses >= p.maxUses) return 'spent';
    return null;
  }

  function renderStats() {
    $('#stEntries').textContent = stats.entries || 0;
    $('#stDenied').textContent = stats.denied || 0;
    $('#stCalls').textContent = stats.calls || 0;
    $('#stActive').textContent = [...tickets, ...cards].filter((p) => !passProblem(p)).length;
  }

  // ───────────── звук ─────────────
  // [частота, начало, длительность, форма] для каждой мелодии
  const TONES = {
    soft: { gap: 1600, notes: [[660, 0, .22, 'sine'], [880, .25, .22, 'sine']] },
    bell: { gap: 2200, notes: [[1046, 0, .9, 'sine'], [1568, .02, .6, 'sine']] },
    digital: { gap: 1400, notes: [[880, 0, .1, 'square'], [880, .18, .1, 'square'], [1175, .36, .16, 'square']] },
    chime: { gap: 2000, notes: [[523, 0, .4, 'triangle'], [659, .22, .4, 'triangle'], [784, .44, .6, 'triangle']] },
  };
  function ensureAudio() {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch {}
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  function playTone(name, volume) {
    if (!ensureAudio()) return;
    const tone = TONES[name] || TONES.soft;
    const peak = Math.max(0.0002, (volume / 100) * 0.35);
    const t = audioCtx.currentTime;
    for (const [f, d, len, type] of tone.notes) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = type;
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t + d);
      g.gain.exponentialRampToValueAtTime(type === 'square' ? peak * 0.4 : peak, t + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d + len);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + d);
      o.stop(t + d + len + 0.05);
    }
  }
  function beep() { playTone(P('sounds', 'tone', 'soft'), P('sounds', 'volume', 70)); }
  function startRing() {
    stopRing();
    if (!P('sounds', 'ring', true)) return;
    beep();
    ringTimer = setInterval(beep, (TONES[P('sounds', 'tone', 'soft')] || TONES.soft).gap);
  }
  function stopRing() { clearInterval(ringTimer); ringTimer = null; }

  // ───────────── уведомления системы ─────────────
  function notify(title, body, tag) {
    try {
      if (!('Notification' in window)) return;
      const show = () => { const n = new Notification(title, { body, tag, silent: true }); n.onclick = () => { window.focus(); n.close(); }; };
      if (Notification.permission === 'granted') show();
      else if (Notification.permission === 'default') Notification.requestPermission().then((r) => { if (r === 'granted') show(); });
    } catch {}
  }

  // ───────────── камера (WebRTC) ─────────────
  function setCam(mode, text) {
    camMode = mode;
    $('#camPh').hidden = mode === 'live';
    $('#camPhText').textContent = mode === 'connecting' ? 'Подключаемся к камере…' : text || 'Камера выключена';
    $('#liveBadge').hidden = mode !== 'live';
    $('#btnCamOn').hidden = mode !== 'off';
    $('#btnCamOff').hidden = mode === 'off';
    if (mode !== 'live') $('#remote').srcObject = null;
  }

  function watch(auto) {
    if (!state.kioskOnline) return toast('Киоск не в сети', 'err');
    autoCam = !!auto;
    setCam('connecting');
    socket.emit('camera:watch', ackToast());
  }
  function stopWatch() {
    autoCam = false;
    socket.emit('camera:stop');
    closePc();
    setCam('off');
  }
  function closePc() {
    if (pc) { try { pc.close(); } catch {} }
    pc = null;
    pendingIce = [];
  }

  async function onOffer({ sdp }) {
    closePc();
    const conn = new RTCPeerConnection(RTC_CONFIG);
    pc = conn;
    conn.ontrack = (e) => {
      const v = $('#remote');
      if (v.srcObject !== e.streams[0]) v.srcObject = e.streams[0];
      v.play().catch(() => {});
      setCam('live');
    };
    conn.onicecandidate = (e) => { if (e.candidate) socket.emit('rtc:ice', { candidate: e.candidate }); };
    conn.onconnectionstatechange = () => {
      if (pc === conn && (conn.connectionState === 'failed' || conn.connectionState === 'closed')) {
        closePc();
        setCam('off', 'Связь с камерой потеряна');
      }
    };
    try {
      await conn.setRemoteDescription(sdp);
      for (const c of pendingIce) { try { await conn.addIceCandidate(c); } catch {} }
      pendingIce = [];
      const answer = await conn.createAnswer();
      await conn.setLocalDescription(answer);
      socket.emit('rtc:answer', { sdp: conn.localDescription });
    } catch {
      toast('Не удалось подключиться к камере', 'err');
      closePc();
      setCam('off');
    }
  }

  async function onIce({ candidate }) {
    if (!candidate) return;
    if (!pc || !pc.remoteDescription) { pendingIce.push(candidate); return; }
    try { await pc.addIceCandidate(candidate); } catch {}
  }

  $('#btnCamOn').addEventListener('click', () => watch(false));
  $('#btnCamOff').addEventListener('click', stopWatch);
  $('#btnSound').addEventListener('click', () => {
    const v = $('#remote');
    v.muted = !v.muted;
    $('#btnSound').textContent = v.muted ? 'Включить звук' : 'Выключить звук';
  });
  $('#btnFull').addEventListener('click', () => {
    const w = $('#videoWrap');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (w.requestFullscreen) w.requestFullscreen().catch(() => {});
  });
  // Снимок текущего кадра
  $('#btnSnap').addEventListener('click', () => {
    const v = $('#remote');
    if (camMode !== 'live' || !v.videoWidth) return toast('Сначала включите камеру', 'err');
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    c.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `domofon-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    }, 'image/png');
  });

  // ───────────── управление ─────────────
  $('#btnOpen').addEventListener('click', () => socket.emit('door:open', ackToast('Дверь открыта')));
  async function toggleLock() {
    if (!state.lockdown && P('panel', 'confirmLock', true)) {
      const ok = await UI.confirm('Посетители не смогут войти ни одним способом, пока вы не разблокируете дверь.', { title: 'Заблокировать дверь?', ok: 'Заблокировать' });
      if (!ok) return;
    }
    socket.emit('door:lockdown', { on: !state.lockdown }, ackToast());
  }
  $('#btnLock').addEventListener('click', toggleLock);
  $$('.method').forEach((b) => b.addEventListener('click', () => {
    const method = b.dataset.method;
    socket.emit('auth:request', { method }, ackToast(`Посетителю доступно только: ${METHOD_NAMES[method]}`));
  }));
  $('#reqNone').addEventListener('click', () => socket.emit('auth:request', { method: 'none' }, ackToast('Выбор сброшен')));
  $('#sticky').addEventListener('change', (e) => socket.emit('auth:sticky', { on: e.target.checked }, ackToast()));

  $('#btnAnswer').addEventListener('click', () => { stopRing(); socket.emit('call:answer', ackToast()); });
  $('#btnCallOpen').addEventListener('click', () => socket.emit('door:open', ackToast('Дверь открыта')));
  $('#btnCallEnd').addEventListener('click', () => { stopRing(); socket.emit('call:end', ackToast()); });

  // ── сообщение на весь экран ──
  $('#noticeSec').addEventListener('change', () => { $('#noticeCustomWrap').hidden = $('#noticeSec').value !== 'custom'; });

  $('#noticeForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('#noticeText').value.trim();
    if (!text) return;
    let seconds = $('#noticeSec').value;
    if (seconds === 'custom') seconds = parseInt($('#noticeCustom').value, 10) || 0;
    if (seconds === 0 && $('#noticeSec').value === 'custom') return toast('Укажите время в секундах', 'err');
    socket.emit('notice:send', { text, seconds: Number(seconds), dismissible: $('#noticeDismiss').checked }, (res) => {
      if (res && res.ok) {
        toast(res.delivered ? 'Сообщение на экране' : 'Киоск не в сети: сообщение появится при подключении');
        $('#noticeText').value = '';
      } else toast((res && res.text) || 'Ошибка', 'err');
    });
  });
  $('#noticeClear').addEventListener('click', () => socket.emit('notice:clear', ackToast('Сообщение убрано')));

  // быстрые ответы
  function renderReplies() {
    $('#quickReplies').innerHTML = quickReplies
      .map((t, i) => `<span class="qr"><button type="button" data-fill="${i}">${esc(t)}</button><button type="button" class="x" data-del="${i}" aria-label="Удалить шаблон">×</button></span>`)
      .join('');
  }
  $('#quickReplies').addEventListener('click', (e) => {
    const f = e.target.closest('[data-fill]');
    const d = e.target.closest('[data-del]');
    if (f) { $('#noticeText').value = quickReplies[+f.dataset.fill] || ''; $('#noticeText').focus(); }
    if (d) {
      quickReplies = quickReplies.filter((_, i) => i !== +d.dataset.del);
      renderReplies();
      socket.emit('replies:set', quickReplies, ackToast());
    }
  });
  $('#saveReply').addEventListener('click', () => {
    const t = $('#noticeText').value.trim();
    if (!t) return toast('Сначала введите текст сообщения', 'err');
    if (quickReplies.includes(t)) return toast('Такой шаблон уже есть');
    if (quickReplies.length >= 10) return toast('Не больше 10 шаблонов', 'err');
    quickReplies = [...quickReplies, t.slice(0, 80)];
    renderReplies();
    socket.emit('replies:set', quickReplies, ackToast('Шаблон сохранён'));
  });

  // звонки
  $('#callsOn').addEventListener('change', (e) => socket.emit('calls:set', { on: e.target.checked }, (res) => {
    if (!res || !res.ok) { toast('Не удалось изменить', 'err'); e.target.checked = !e.target.checked; }
    else toast(e.target.checked ? 'Звонки включены' : 'Звонки отключены');
  }));

  // одноразовые коды
  function renderOtp() {
    $('#otpCount').hidden = $('#otpCount2').hidden = !otp.length;
    $('#otpCount').textContent = $('#otpCount2').textContent = otp.length;
    $('#otpList').innerHTML = otp
      .map((o) => `<div class="otp"><b class="mono">${esc(o.code)}</b><span>${esc(o.label) || 'без подписи'}</span>
        <button class="ib" data-copy="${esc(o.code)}" title="Копировать" aria-label="Копировать">${ICONS.copy}</button>
        <button class="ib dng" data-del="${esc(o.id)}" title="Удалить" aria-label="Удалить">${ICONS.del}</button></div>`)
      .join('');
  }
  $('#otpForm').addEventListener('submit', (e) => {
    e.preventDefault();
    socket.emit('otp:create', { label: $('#otpLabel').value.trim() }, (res) => {
      if (res && res.ok) { $('#otpLabel').value = ''; toast(`Одноразовый код: ${res.code}`); }
      else toast((res && res.text) || 'Ошибка', 'err');
    });
  });
  $('#otpList').addEventListener('click', (e) => {
    const c = e.target.closest('[data-copy]');
    const d = e.target.closest('[data-del]');
    if (c) {
      const tmp = document.createElement('input');
      tmp.value = c.dataset.copy;
      copyText(tmp);
    }
    if (d) socket.emit('otp:delete', d.dataset.del, ackToast('Код удалён'));
  });

  function fillSettings(s) {
    $('#setCode').value = s.code;
    $('#setSec').value = s.openSeconds;
    quickReplies = s.quickReplies || [];
    renderReplies();
  }
  $('#setForm').addEventListener('submit', (e) => {
    e.preventDefault();
    socket.emit('settings:update', { code: $('#setCode').value.trim(), openSeconds: $('#setSec').value }, ackToast('Настройки сохранены'));
  });

  // ───────────── пропуска ─────────────
  const fmtDT = (ts) => (ts ? new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');

  const ICONS = {
    barcode: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><path d="M4 5v14M8 5v14M12 5v14M16 5v14M20 5v14"/></svg>',
    cmd: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l6-6-6-6M12 19h8"/></svg>',
    edit: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    reset: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
    block: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/></svg>',
    copy: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
    fp: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 11v4a6 6 0 0 1-1 3M8 14a4 4 0 0 1 8 0v1M5 16a7 7 0 0 1 14 0M4 11a8 8 0 0 1 16 0M9 21a10 10 0 0 0 1.5-3"/></svg>',
    del: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>',
  };

  function statusBadge(p) {
    const s = passProblem(p);
    if (s === 'blocked') return '<span class="badge blocked">Заблокирован</span>';
    if (s === 'expired') return '<span class="badge expired">Срок истёк</span>';
    if (s === 'spent') return '<span class="badge spent">Исчерпан</span>';
    return '<span class="badge ok">Активен</span>';
  }
  function usesCell(p) {
    const pct = p.maxUses > 0 ? Math.min(100, (p.uses / p.maxUses) * 100) : 0;
    return `${p.uses} / ${p.maxUses > 0 ? p.maxUses : '∞'}${p.maxUses > 0 ? `<div class="meter"><i style="width:${pct}%"></i></div>` : ''}`;
  }
  const dash = '<span class="muted">—</span>';
  const btn = (act, id, title, icon, cls = '') => `<button class="ib ${cls}" data-act="${act}" data-id="${id}" title="${esc(title)}" aria-label="${esc(title)}">${icon}</button>`;

  function renderPasses() {
    $('#cntT').textContent = tickets.length;
    $('#cntC').textContent = cards.length;
    const q = $('#pSearch').value.trim().toLowerCase();

    // билеты
    const tl = tickets.filter((t) => !q || t.number.toLowerCase().includes(q) || (t.name || '').toLowerCase().includes(q));
    $('#tBody').innerHTML = tl.length
      ? tl.map((t) => `<tr>
          <td class="mono">${esc(t.number)}</td>
          <td>${esc(t.name) || dash}</td>
          <td>${usesCell(t)}</td>
          <td>${statusBadge(t)}</td>
          <td><div class="acts">
            ${btn('barcode', t.id, 'Штрихкод и печать', ICONS.barcode)}
            ${btn('edit', t.id, 'Изменить', ICONS.edit)}
            ${btn('reset', t.id, 'Сбросить использования', ICONS.reset)}
            ${btn('toggle', t.id, t.blocked ? 'Разблокировать' : 'Заблокировать', ICONS.block)}
            ${btn('delete', t.id, 'Удалить', ICONS.del, 'dng')}
          </div></td></tr>`).join('')
      : `<tr><td colspan="5" class="empty">${tickets.length ? 'Ничего не найдено' : 'Билетов пока нет. Добавьте первый выше.'}</td></tr>`;

    // карты
    const cl = cards.filter((c) => !q || c.name.toLowerCase().includes(q));
    $('#cBody').innerHTML = cl.length
      ? cl.map((c) => `<tr>
          <td><b>${esc(c.name)}</b>${c.uid ? `<span class="uid mono">${esc(c.uid.replace(/(..)(?=.)/g, '$1:'))}</span>` : ''}${c.bio ? '<span class="uid">отпечаток привязан</span>' : ''}</td>
          <td>${usesCell(c)}</td>
          <td>${c.lastUsedAt ? fmtDT(c.lastUsedAt) : dash}</td>
          <td>${statusBadge(c)}</td>
          <td><div class="acts">
            ${btn('cmd', c.id, 'Команда для автоматизации', ICONS.cmd)}
            ${btn('bio', c.id, c.bio ? 'Отпечаток привязан: управление' : 'Привязать отпечаток', ICONS.fp)}
            ${btn('edit', c.id, 'Изменить', ICONS.edit)}
            ${btn('reset', c.id, 'Сбросить использования', ICONS.reset)}
            ${btn('toggle', c.id, c.blocked ? 'Разблокировать' : 'Заблокировать', ICONS.block)}
            ${btn('delete', c.id, 'Удалить', ICONS.del, 'dng')}
          </div></td></tr>`).join('')
      : `<tr><td colspan="5" class="empty">${cards.length ? 'Ничего не найдено' : 'Карт пока нет. Добавьте первую выше и получите команду для iPhone.'}</td></tr>`;
  }

  $('#pSearch').addEventListener('input', renderPasses);

  $$('.tab').forEach((b) => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    $$('.tab').forEach((x) => x.classList.toggle('active', x === b));
    $('#tForm').hidden = tab !== 'ticket';
    $('#tWrap').hidden = tab !== 'ticket';
    $('#cForm').hidden = tab !== 'card';
    $('#cAppNote').hidden = tab !== 'card';
    $('#cWrap').hidden = tab !== 'card';
  }));

  // ── билеты ──
  $('#tBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const t = tickets.find((x) => x.id === b.dataset.id);
    if (!t) return;
    switch (b.dataset.act) {
      case 'barcode': showBarcode(t); break;
      case 'edit': startEditTicket(t); break;
      case 'reset': socket.emit('ticket:reset', t.id, ackToast('Использования сброшены')); break;
      case 'toggle': socket.emit('ticket:toggle', t.id, ackToast()); break;
      case 'delete':
        UI.confirm(`Билет ${t.number} будет удалён без возможности восстановления.`, { title: 'Удалить билет?', ok: 'Удалить' }).then((ok) => { if (ok) socket.emit('ticket:delete', t.id, ackToast('Билет удалён')); });
        break;
    }
  });

  function startEditTicket(t) {
    editingTicket = t.id;
    $('#tNumber').value = t.number;
    $('#tNumber').disabled = true;
    $('#tGen').disabled = true;
    $('#tName').value = t.name || '';
    $('#tMax').value = t.maxUses;
    $('#tSubmit').textContent = 'Сохранить';
    $('#tCancel').hidden = false;
    $('#tName').focus();
  }
  function resetTicketForm() {
    editingTicket = null;
    $('#tForm').reset();
    $('#tMax').value = 1;
    $('#tNumber').disabled = false;
    $('#tGen').disabled = false;
    $('#tSubmit').textContent = 'Добавить';
    $('#tCancel').hidden = true;
  }
  $('#tCancel').addEventListener('click', resetTicketForm);

  // ── регистрация билета с киоска ──
  $('#tScan').addEventListener('click', () => {
    if (state.enroll) return;
    socket.emit('enroll:start', ackToast());
  });
  $('#enrollCancel').addEventListener('click', () => socket.emit('enroll:cancel', ackToast('Регистрация отменена')));
  function onEnrollValue({ value }) {
    if (tab !== 'ticket') $('.tab[data-tab="ticket"]').click();
    if (editingTicket) resetTicketForm();
    $('#tNumber').value = value;
    const w = $('#tNumber').closest('.num-wrap');
    w.classList.remove('flash');
    void w.offsetWidth;
    w.classList.add('flash');
    $('#tName').focus();
    beepOnce();
    toast(`Билет считан: ${value}. Укажите имя и лимит`);
  }
  // короткий сигнал, что билет считан (если звук уже разрешён браузером)
  function beepOnce() {
    if (!audioCtx || !P('sounds', 'beep', true)) return;
    try {
      if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
      const t = audioCtx.currentTime;
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.frequency.value = 988;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, P('sounds', 'volume', 70) / 100 * 0.28), t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      o.connect(g).connect(audioCtx.destination);
      o.start(t);
      o.stop(t + 0.2);
    } catch {}
  }

  $('#tGen').addEventListener('click', () => {
    let n;
    do { n = String(Math.floor(1000000000 + Math.random() * 9000000000)); } while (tickets.some((t) => t.number === n));
    $('#tNumber').value = n;
  });

  $('#tForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = { number: $('#tNumber').value.trim(), name: $('#tName').value.trim(), maxUses: $('#tMax').value };
    const done = (okMsg) => (res) => {
      if (res && res.ok) { toast(okMsg); resetTicketForm(); }
      else toast((res && res.text) || 'Ошибка', 'err');
    };
    if (editingTicket) socket.emit('ticket:update', { id: editingTicket, ...payload }, done('Билет обновлён'));
    else socket.emit('ticket:add', payload, done('Билет добавлен'));
  });

  function showBarcode(t) {
    $('#bcName').textContent = t.name || 'Билет';
    $('#bcInfo').textContent = t.maxUses > 0 ? `Проходов: ${t.maxUses}` : 'Проходов без ограничений';
    const svg = $('#bcSvg');
    svg.innerHTML = '';
    if (window.JsBarcode) {
      JsBarcode(svg, t.number, { format: 'CODE128', lineColor: '#000', width: 3, height: 90, displayValue: true, fontSize: 20, margin: 10 });
    } else {
      toast('Библиотека штрихкодов не загружена. Выполните npm install', 'err');
    }
    $('#bcModal').hidden = false;
  }
  $('#bcClose').addEventListener('click', () => { $('#bcModal').hidden = true; });
  $('#bcModal').addEventListener('click', (e) => { if (e.target.id === 'bcModal') $('#bcModal').hidden = true; });
  $('#bcPrint').addEventListener('click', () => window.print());

  // ── NFC-карты ──
  $('#cBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const c = cards.find((x) => x.id === b.dataset.id);
    if (!c) return;
    switch (b.dataset.act) {
      case 'cmd': openNfcModal(c.id); break;
      case 'bio': openBio(c.id); break;
      case 'edit': startEditCard(c); break;
      case 'reset': socket.emit('card:reset', c.id, ackToast('Использования сброшены')); break;
      case 'toggle': socket.emit('card:toggle', c.id, ackToast()); break;
      case 'delete':
        UI.confirm(`Карта «${c.name}» будет удалена. Автоматизация на iPhone перестанет работать.`, { title: 'Удалить карту?', ok: 'Удалить' }).then((ok) => { if (ok) socket.emit('card:delete', c.id, ackToast('Карта удалена')); });
        break;
    }
  });

  function startEditCard(c) {
    editingCard = c.id;
    $('#cName').value = c.name;
    $('#cMax').value = c.maxUses;
    $('#cUid').value = (c.uid || '').replace(/(..)(?=.)/g, '$1:');
    $('#cSubmit').textContent = 'Сохранить';
    $('#cCancel').hidden = false;
    $('#cName').focus();
  }
  function resetCardForm() {
    editingCard = null;
    $('#cForm').reset();
    $('#cMax').value = 0;
    $('#cSubmit').textContent = 'Добавить карту';
    $('#cCancel').hidden = true;
  }
  $('#cCancel').addEventListener('click', resetCardForm);
  $('#cScan').addEventListener('click', () => {
    if (state.cardEnroll) return;
    socket.emit('cenroll:start', ackToast());
  });
  $('#cEnrollCancel').addEventListener('click', () => socket.emit('cenroll:cancel', ackToast('Ожидание отменено')));

  // ───────────── отпечаток пальца ─────────────
  let bioCard = null;
  let bioTimer = null;
  function bioRender() {
    const c = cards.find((x) => x.id === bioCard);
    if (!c) { UI.closeModal('bioModal'); return; }
    $('#bioName').textContent = c.name;
    $('#bioBound').hidden = !c.bio;
    $('#bioBoundText').textContent = c.bio ? `Привязан ${fmtDT(c.bio.at)}${c.bio.device ? ', ' + c.bio.device : ''}` : '';
    $('#bioUnbind').hidden = !c.bio;
  }
  function openBio(id) {
    bioCard = id;
    $('#bioCode').textContent = '······';
    $('#bioLeft').textContent = '';
    clearInterval(bioTimer);
    bioRender();
    UI.openModal('bioModal');
    socket.emit('bio:invite', id, (r) => {
      if (!r || !r.ok) { toast((r && r.text) || 'Ошибка', 'err'); return; }
      $('#bioCode').textContent = r.code;
      const end = Date.now() + r.expiresIn * 1000;
      const tick = () => {
        const left = Math.max(0, Math.round((end - Date.now()) / 1000));
        $('#bioLeft').textContent = left ? `Код действует ещё ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'Код устарел. Закройте окно и откройте снова';
        if (!left) clearInterval(bioTimer);
      };
      tick();
      bioTimer = setInterval(tick, 1000);
    });
  }
  $('#bioModal').addEventListener('modal:closed', () => { clearInterval(bioTimer); bioCard = null; });
  $('#bioUnbind').addEventListener('click', async () => {
    const ok = await UI.confirm('Вход по отпечатку для этой карты перестанет работать. Саму карту это не удалит.', { title: 'Отвязать отпечаток?', ok: 'Отвязать' });
    if (ok && bioCard) socket.emit('bio:unbind', bioCard, ackToast('Отпечаток отвязан'));
  });

  // ───────────── приложение для iPhone ─────────────
  let appPair = '';
  function fillApp() {
    $('#apQr').textContent = '…';
    socket.emit('app:info', (r) => {
      if (!r || !r.ok) { toast('Не удалось получить ключ', 'err'); return; }
      $('#apUrl').value = r.url;
      $('#apKey').value = r.key;
      appPair = r.pair;
      socket.emit('qr:text', r.pair, (q) => {
        if (appPair === r.pair) { if (q && q.ok) $('#apQr').innerHTML = q.svg; else $('#apQr').textContent = 'QR недоступен'; }
      });
    });
  }
  document.addEventListener('click', (e) => { if (e.target.closest('[data-open="appModal"]')) fillApp(); });
  $('#apUrlCopy').addEventListener('click', () => copyText($('#apUrl')));
  $('#apKeyCopy').addEventListener('click', () => copyText($('#apKey')));
  $('#apRegen').addEventListener('click', async () => {
    const ok = await UI.confirm('Приложение на телефоне перестанет работать, пока вы не подключите его заново по новому QR-коду.', { title: 'Перевыпустить ключ?', ok: 'Перевыпустить' });
    if (ok) { socket.emit('app:regen', () => { toast('Ключ перевыпущен'); fillApp(); }); }
  });

  $('#cForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = { name: $('#cName').value.trim(), maxUses: $('#cMax').value, uid: $('#cUid').value.trim() };
    if (editingCard) {
      socket.emit('card:update', { id: editingCard, ...payload }, (res) => {
        if (res && res.ok) { toast('Карта обновлена'); resetCardForm(); }
        else toast((res && res.text) || 'Ошибка', 'err');
      });
    } else {
      socket.emit('card:add', payload, (res) => {
        if (res && res.ok) {
          const hadUid = !!payload.uid;
          resetCardForm();
          if (hadUid) toast('Карта добавлена');
          else openNfcModal(res.id); // без метки: сразу показываем команду для автоматизации
        } else toast((res && res.text) || 'Ошибка', 'err');
      });
    }
  });

  function nfcUrl(c) { return `${nfcBase.replace(/\/+$/, '')}/api/nfc/${c.token}`; }

  function refreshNfcModal() {
    const c = cards.find((x) => x.id === nfcCardId);
    if (!c) { $('#nfcModal').hidden = true; nfcCardId = null; return; }
    const url = nfcUrl(c);
    $('#nfcTitle').textContent = `Карта «${c.name}»`;
    $('#nfcUrl').value = url;
    $('#nfcCurl').value = `curl -X POST "${url}"`;
    $('#nfcHttpsWarn').hidden = !url.startsWith('https://');
    loadNfcQr(url);
  }

  // QR-код с адресом карты: iPhone открывает страницу быстрой настройки
  let nfcQrFor = '';
  function loadNfcQr(url) {
    if (nfcQrFor === url) return;
    nfcQrFor = url;
    $('#nfcQr').textContent = '…';
    socket.emit('qr:text', url, (res) => {
      if (nfcQrFor !== url) return;
      if (res && res.ok && res.svg) $('#nfcQr').innerHTML = res.svg;
      else { nfcQrFor = ''; $('#nfcQr').textContent = 'QR недоступен'; }
    });
  }
  function openNfcModal(id) {
    nfcCardId = id;
    refreshNfcModal();
    if (nfcCardId) $('#nfcModal').hidden = false;
  }
  function copyText(input) {
    const text = input.value;
    const fallback = () => { input.select(); try { document.execCommand('copy'); toast('Скопировано'); } catch { toast('Выделите и скопируйте вручную', 'err'); } };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(() => toast('Скопировано'), fallback);
    else fallback();
  }
  $('#nfcCopy').addEventListener('click', () => copyText($('#nfcUrl')));
  $('#nfcCurlCopy').addEventListener('click', () => copyText($('#nfcCurl')));
  $('#nfcClose').addEventListener('click', () => { $('#nfcModal').hidden = true; nfcCardId = null; });
  $('#nfcModal').addEventListener('click', (e) => { if (e.target.id === 'nfcModal') { $('#nfcModal').hidden = true; nfcCardId = null; } });
  $('#nfcRegen').addEventListener('click', () => {
    if (!nfcCardId) return;
    UI.confirm('Старая команда в автоматизации на iPhone перестанет работать.', { title: 'Перевыпустить ключ?', ok: 'Перевыпустить' }).then((ok) => {
      if (ok && nfcCardId) socket.emit('card:regen', nfcCardId, ackToast('Ключ перевыпущен, обновите команду на iPhone'));
    });
  });

  // ───────────── журнал ─────────────
  function renderLogs() {
    const list = logs.slice(-120).reverse();
    $('#logList').innerHTML = list.length
      ? list.map((l) => {
          const time = new Date(l.t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
          return `<div class="log-item ${esc(l.type)}"><i></i><time>${time}</time><span>${esc(l.text)}</span></div>`;
        }).join('')
      : '<div class="empty">Событий пока нет</div>';
  }

  $('#btnCsv').addEventListener('click', () => {
    const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
    const rows = [['Время', 'Тип', 'Событие'].map(q).join(';')];
    logs.forEach((l) => rows.push([new Date(l.t).toLocaleString('ru-RU'), l.type, l.text].map(q).join(';')));
    const blob = new Blob(['﻿' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `domofon-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  // ───────────── меню «Ещё», горячие клавиши ─────────────
  $('#mnCsv').addEventListener('click', () => $('#btnCsv').click());

  document.addEventListener('keydown', (e) => {
    if (!P('panel', 'hotkeys', true) || e.ctrlKey || e.metaKey || e.altKey) return;
    if ($('#app').hidden || document.querySelector('.modal:not([hidden])')) return;
    const tg = e.target;
    if (tg && (tg.tagName === 'INPUT' || tg.tagName === 'TEXTAREA' || tg.tagName === 'SELECT' || tg.isContentEditable)) return;
    const k = e.key.toLowerCase();
    if (k === 'o' || k === 'щ') { e.preventDefault(); $('#btnOpen').click(); }
    else if (k === 'l' || k === 'д') { e.preventDefault(); $('#btnLock').click(); }
    else if (e.key === ' ' && state.call && !state.call.answered && document.activeElement.tagName !== 'BUTTON') { e.preventDefault(); $('#btnAnswer').click(); }
  });

  // ───────────── «Подключить киоск» ─────────────
  let desk = null; // сведения от программы для Windows
  let cnQrFor = '';
  async function fillConnect() {
    let url = baseUrl || location.origin;
    let pub = '';
    if (window.desktop && window.desktop.app_get) {
      try {
        desk = await window.desktop.app_get();
        if (desk && desk.ok) {
          const info = desk.info || {};
          if (info.lan) url = `${info.https ? 'https' : 'http'}://${info.lan}:${info.port}`;
          pub = desk.tunnel && desk.tunnel.url || '';
          if (desk.config && desk.config.kioskKey) url += `/?key=${encodeURIComponent(desk.config.kioskKey)}`;
        }
      } catch {}
    }
    if (!/[?]key=/.test(url)) url = url.replace(/\/+$/, '') + '/';
    const useUrl = pub || url;
    $('#cnUrl').value = useUrl;
    $('#cnTunnel').hidden = !pub;
    $('#cnPublic').value = pub;
    $('#cnNote').textContent = keyRequired && !/[?]key=/.test(useUrl) ? 'На сервере задан ключ киоска: добавьте к адресу ?key=ВАШ_КЛЮЧ.' : '';
    $('#cnHttps').hidden = !(useUrl.startsWith('https://') && !pub);
    if (cnQrFor !== useUrl) {
      cnQrFor = useUrl;
      $('#cnQr').textContent = '…';
      socket.emit('qr:text', useUrl, (res) => {
        if (cnQrFor !== useUrl) return;
        if (res && res.ok && res.svg) $('#cnQr').innerHTML = res.svg;
        else { cnQrFor = ''; $('#cnQr').textContent = 'QR недоступен'; }
      });
    }
  }
  $('#btnConnect').addEventListener('click', fillConnect);
  $('#cnCopy').addEventListener('click', () => copyText($('#cnUrl')));
  $('#cnPublicCopy').addEventListener('click', () => copyText($('#cnPublic')));

  // доступ для settings.js
  window.Admin = {
    get socket() { return socket; },
    get prefs() { return prefs; },
    get state() { return state; },
    toast, ackToast, copyText, esc, playTone, ensureAudio, fillConnect, notify,
  };
})();
