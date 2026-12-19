(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const qs = new URLSearchParams(location.search);

  const store = {
    get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  };

  // Ключ киоска: из адреса (?key=...) или из памяти
  if (qs.get('key')) store.set('kioskKey', qs.get('key'));
  const KEY = qs.get('key') || store.get('kioskKey');
  // ?camera=back включает заднюю камеру вместо фронтальной
  const FACING = qs.get('camera') === 'back' ? 'environment' : 'user';

  // Манифест подставляем скриптом, чтобы ключ киоска попал в start_url (нужно для иконки на iPhone)
  const mf = document.createElement('link');
  mf.rel = 'manifest';
  mf.href = '/manifest.webmanifest' + (KEY ? '?key=' + encodeURIComponent(KEY) : '');
  document.head.appendChild(mf);

  const RTC_CONFIG = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const IDLE_MS = 60000;
  const CALL_TIMEOUT_MS = 60000;
  const DENIED_MS = 3500;

  const METHOD_LABEL = {
    code: 'ввод кода',
    ticket: 'билет',
    qr: 'билет с телефона',
    nfc: 'NFC-карта',
  };

  const socket = io({ auth: { role: 'kiosk', key: KEY } });

  // ───────────── состояние ─────────────
  let state = { lockdown: false, doorOpen: false, call: null, authRequest: null, openSeconds: 5, callsEnabled: true, enroll: false, notice: null };
  let userScreen = 'menu';
  let shown = null;
  let callPending = false;
  let callTimer = null;
  let idleTimer = null;
  let replaced = false;

  // ───────────── вспомогательное ─────────────
  let toastTimer;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
  }

  function tick() {
    const d = new Date();
    $('#time').textContent = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    $('#date').textContent = d.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' });
  }
  tick();
  setInterval(tick, 10000);

  // ───────────── полный экран, iPhone/iPad, защита от выхода ─────────────
  const root = document.documentElement;
  const reqFs = root.requestFullscreen || root.webkitRequestFullscreen;
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(display-mode: fullscreen)').matches;

  function inFs() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }
  function toggleFs() {
    try {
      let p;
      if (inFs()) p = (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      else if (reqFs) p = reqFs.call(root);
      if (p && p.catch) p.catch(() => {});
    } catch {}
  }

  if (!reqFs || isStandalone) $('#fsBtn').hidden = true; // на iPhone Safari полный экран только через «На экран Домой»
  $('#fsBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleFs(); });

  // На iPhone/iPad в обычном Safari показываем подсказку, как получить полный экран
  if (isIOS && !isStandalone && !store.get('iosHintClosed')) {
    $('#iosHint').hidden = false;
  }
  $('#iosHintClose').addEventListener('click', () => {
    $('#iosHint').hidden = true;
    store.set('iosHintClosed', '1');
  });

  // Первое касание включает полный экран (где браузер это разрешает)
  let triedFs = false;
  document.addEventListener('pointerdown', () => {
    if (!triedFs && reqFs && !inFs() && !isStandalone) {
      triedFs = true;
      toggleFs();
    }
    keepAwake();
  });

  // Экран не гаснет
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
    } catch {}
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) keepAwake(); });
  keepAwake();

  // Запрет масштабирования, контекстного меню, кнопки «Назад» в браузере
  ['gesturestart', 'gesturechange', 'gestureend'].forEach((ev) => document.addEventListener(ev, (e) => e.preventDefault()));
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('dblclick', (e) => e.preventDefault());
  try {
    history.pushState({ k: 1 }, '', location.href);
    window.addEventListener('popstate', () => history.pushState({ k: 1 }, '', location.href));
  } catch {}

  // ───────────── экраны ─────────────
  // Приоритет: выбранный администратором способ > вызов > блокировка > выбор посетителя.
  // Способ администратора показывается даже при блокировке двери.
  function currentScreen() {
    if (state.enroll) return 'ticket'; // администратор регистрирует новый билет: камера, без выбора способа
    const r = state.authRequest;
    if (r) return r.method;
    if (state.call) return 'call';
    if (state.lockdown) return 'lock';
    return userScreen;
  }

  function render() {
    const name = currentScreen();
    const locked = !!state.authRequest;
    document.body.classList.toggle('locked-mode', locked);
    document.body.classList.toggle('enroll-mode', !!state.enroll);
    $('#ticketTitle').textContent = state.enroll ? 'Регистрация билета' : 'Покажите билет камере';
    if (name === 'ticket' && scanActive && !scanBusy()) {
      setScanStatus(state.enroll ? 'Покажите штрихкод или QR нового билета' : 'Поднесите штрихкод билета в рамку');
    }

    // звонки: в меню кнопка недоступна, на экране блокировки её нет совсем
    const calls = state.callsEnabled !== false;
    $('#btnCall').disabled = !calls;
    $('#callLabel').textContent = calls ? 'Позвонить администратору' : 'Звонки отключены';
    $('#btnCallLock').hidden = !calls;
    renderNotice();

    if (name !== shown) {
      $$('.screen').forEach((el) => el.classList.toggle('active', el.id === 's-' + name));
      const prev = shown;
      shown = name;
      onLeave(prev);
      onEnter(name);
    }

    const answered = !!(state.call && state.call.answered);
    $('#callText').textContent = answered ? 'Администратор на связи' : 'Вызываем администратора…';
    $('#callSub').textContent = answered ? 'Администратор вас видит' : 'Ожидайте ответа';

    const chip = $('#reqChip');
    chip.hidden = !locked;
    if (locked) chip.textContent = 'Способ входа: ' + (METHOD_LABEL[state.authRequest.method] || '');
  }

  function onEnter(name) {
    if (name === 'code') resetCode();
    if (name === 'qr') startQR();
    if (name === 'ticket') startTicketScan();
    if (name === 'call') bindVideos();
  }
  function onLeave(name) {
    if (name === 'qr') stopQR();
    if (name === 'ticket') { stopTicketScan(); maybeStopStream(); }
  }

  function setUser(name) {
    if (state.authRequest) return; // посетитель не может менять способ, выбранный администратором
    userScreen = name;
    touch();
    render();
  }

  // Если никто не нажимает, возвращаемся в меню (кроме способа, выбранного администратором)
  function touch() {
    clearTimeout(idleTimer);
    if (!state.authRequest && userScreen !== 'menu') idleTimer = setTimeout(() => setUser('menu'), IDLE_MS);
  }
  ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, touch));

  $('#btnCode').addEventListener('click', () => setUser('code'));
  $('#btnTicket').addEventListener('click', () => setUser('ticket'));
  $('#btnNfc').addEventListener('click', () => setUser('nfc'));
  $('#btnQr').addEventListener('click', () => setUser('qr'));
  $$('[data-back]').forEach((b) => b.addEventListener('click', () => setUser('menu')));
  $('#btnCall').addEventListener('click', startCall);
  $('#btnCallLock').addEventListener('click', startCall);
  $('#btnCancelCall').addEventListener('click', () => cancelCall());

  // ───────────── оверлеи ─────────────
  let openTimer;
  let deniedTimer;

  function showOpen(g) {
    clearTimeout(deniedTimer);
    $('#o-denied').classList.remove('show');
    let sub = 'Проходите';
    if (g.who) sub = `Добро пожаловать, ${g.who}!`;
    if (g.usesLeft !== null && g.usesLeft !== undefined) sub += ` Осталось проходов: ${g.usesLeft}`;
    $('#openSub').textContent = sub;
    const seconds = g.seconds || state.openSeconds || 5;
    const bar = $('#openBar');
    bar.style.animation = 'none';
    void bar.offsetWidth;
    bar.style.animation = `shrink ${seconds}s linear forwards`;
    $('#o-open').classList.add('show');
    clearTimeout(openTimer);
    openTimer = setTimeout(() => $('#o-open').classList.remove('show'), seconds * 1000);
  }

  let enrolledTimer;
  function showEnrolled() {
    $('#o-enrolled').classList.add('show');
    if (navigator.vibrate) navigator.vibrate(80);
    clearTimeout(enrolledTimer);
    enrolledTimer = setTimeout(() => $('#o-enrolled').classList.remove('show'), 2600);
  }

  // ───────────── сообщение администратора на весь экран ─────────────
  let noticeId = null; // какое сообщение уже показано (или закрыто)
  let noticeTimer;
  function renderNotice() {
    const n = state.notice;
    const el = $('#notice');
    if (!n) {
      noticeId = null;
      clearTimeout(noticeTimer);
      el.classList.remove('show');
      return;
    }
    if (noticeId === n.id) return; // это сообщение уже обработано, таймеры идут
    noticeId = n.id;
    $('#noticeText').textContent = n.text;
    $('#noticeClose').hidden = !n.dismissible;
    const wrap = $('#noticeBarWrap');
    const bar = $('#noticeBar');
    clearTimeout(noticeTimer);
    if (n.left !== null && n.left !== undefined) {
      wrap.hidden = false;
      bar.style.animation = 'none';
      void bar.offsetWidth;
      bar.style.animation = `shrink ${n.left / 1000}s linear forwards`;
      // страховка: если связь пропала, сообщение всё равно уберётся по времени
      noticeTimer = setTimeout(() => el.classList.remove('show'), n.left + 800);
    } else {
      wrap.hidden = true;
    }
    el.classList.add('show');
  }
  $('#noticeClose').addEventListener('click', () => {
    if (state.notice && state.notice.dismissible) socket.emit('notice:dismiss', state.notice.id);
    $('#notice').classList.remove('show');
  });

  function showDenied(text) {
    $('#deniedText').textContent = text || 'Доступ запрещён';
    $('#o-denied').classList.add('show');
    if (navigator.vibrate) navigator.vibrate(200);
    clearTimeout(deniedTimer);
    deniedTimer = setTimeout(() => $('#o-denied').classList.remove('show'), DENIED_MS);
  }

  // ───────────── ввод кода ─────────────
  let entered = '';
  let locked = false;
  let blockedUntil = 0;
  let blockTimer = null;
  const dots = $$('.dot');

  function renderDots() {
    dots.forEach((d, i) => d.classList.toggle('filled', i < entered.length));
  }
  function setHint(text, err) {
    const h = $('#hint');
    h.textContent = text;
    h.className = 'hint' + (err ? ' err' : '');
  }
  function resetCode() {
    entered = '';
    locked = false;
    $('#dots').classList.remove('error');
    if (Date.now() >= blockedUntil) setHint('Код из 4 цифр');
    renderDots();
  }

  function press(k) {
    if (locked || Date.now() < blockedUntil) return;
    if (k === 'del') { entered = entered.slice(0, -1); renderDots(); return; }
    if (entered.length >= 4) return;
    entered += k;
    renderDots();
    if (entered.length === 4) submitCode();
  }

  function submitCode() {
    locked = true;
    socket.emit('auth:code', entered, (res) => {
      if (res && res.ok) return; // оверлей «Дверь открыта» включится по событию
      $('#dots').classList.add('error');
      if (navigator.vibrate) navigator.vibrate(200);
      setHint((res && res.text) || 'Неверный код', true);
      if (res && res.reason === 'throttled' && res.wait) {
        blockedUntil = Date.now() + res.wait * 1000;
        clearInterval(blockTimer);
        blockTimer = setInterval(() => {
          const left = Math.ceil((blockedUntil - Date.now()) / 1000);
          if (left <= 0) { clearInterval(blockTimer); setHint('Можно вводить код'); return; }
          setHint(`Слишком много попыток. Подождите ${left} с`, true);
        }, 500);
      }
      setTimeout(() => {
        entered = '';
        locked = false;
        $('#dots').classList.remove('error');
        renderDots();
      }, 700);
    });
  }

  $('#keypad').addEventListener('click', (e) => {
    const b = e.target.closest('[data-k]');
    if (b) press(b.dataset.k);
  });
  document.addEventListener('keydown', (e) => {
    if (shown !== 'code') return;
    if (/^[0-9]$/.test(e.key)) press(e.key);
    else if (e.key === 'Backspace') press('del');
    else if (e.key === 'Escape') setUser('menu');
  });

  // ───────────── камера ─────────────
  let stream = null;
  let streamP = null;
  let audioDenied = false;
  const peers = new Map(); // adminId -> RTCPeerConnection
  const pendingIce = new Map(); // adminId -> candidates[]

  function updateCamChip() {
    $('#camChip').hidden = !(stream && stream.active);
  }

  function bindVideos() {
    ['#selfVideo', '#scanVideo'].forEach((sel) => {
      const v = $(sel);
      if (stream && v.srcObject !== stream) {
        v.srcObject = stream;
        v.play().catch(() => {});
      }
      if (!stream) v.srcObject = null;
    });
    $('#noCam').hidden = !!stream;
  }

  // wantAudio: звонок и просмотр администратором (нужен микрофон). Сканеру билета микрофон не нужен.
  async function ensureStream(wantAudio) {
    const ok = () => stream && stream.active && (!wantAudio || audioDenied || stream.getAudioTracks().length > 0);
    if (ok()) return stream;
    if (streamP) { try { await streamP; } catch {} if (ok()) return stream; }
    streamP = (async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Камера недоступна: нужен HTTPS или localhost');
      }
      if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
      const video = { facingMode: FACING, width: { ideal: 1280 }, height: { ideal: 720 } };
      if (wantAudio && !audioDenied) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ video, audio: true });
        } catch {
          audioDenied = true;
          stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        }
      } else {
        stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
      }
      updateCamChip();
      bindVideos();
      return stream;
    })().finally(() => { streamP = null; });
    return streamP;
  }

  function maybeStopStream() {
    if (callPending || state.call || peers.size > 0 || shown === 'ticket' || !stream) return;
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
    bindVideos();
    updateCamChip();
  }

  // ───────────── сканер билета (камера киоска) ─────────────
  let scanRun = 0;
  let scanActive = false;
  let scanPauseUntil = 0;
  let lastValue = '';
  let lastAt = 0;
  let detector = null;
  let zxReader = null;
  let zxHints = null;
  const scanCanvas = document.createElement('canvas');
  const scanCtx = scanCanvas.getContext('2d', { willReadFrequently: true });

  let statusBusyUntil = 0;
  const scanBusy = () => Date.now() < statusBusyUntil;

  function setScanStatus(text, err) {
    const s = $('#scanStatus');
    s.textContent = text;
    s.className = 'scan-status' + (err ? ' err' : '');
  }

  function setupZX() {
    if (zxReader || !window.ZXing) return;
    const Z = window.ZXing;
    const F = Z.BarcodeFormat;
    zxHints = new Map();
    zxHints.set(Z.DecodeHintType.TRY_HARDER, true);
    zxHints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [
      F.CODE_128, F.CODE_39, F.CODE_93, F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.ITF, F.CODABAR, F.QR_CODE, F.DATA_MATRIX, F.PDF_417,
    ]);
    zxReader = new Z.MultiFormatReader();
  }

  function zxDecode(video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;
    const scale = Math.min(1, 1000 / vw);
    scanCanvas.width = Math.round(vw * scale);
    scanCanvas.height = Math.round(vh * scale);
    scanCtx.drawImage(video, 0, 0, scanCanvas.width, scanCanvas.height);
    try {
      const Z = window.ZXing;
      const lum = new Z.HTMLCanvasElementLuminanceSource(scanCanvas);
      const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(lum));
      return zxReader.decode(bmp, zxHints).getText();
    } catch {
      return null; // штрихкод в кадре не найден
    }
  }

  async function startTicketScan() {
    const run = ++scanRun;
    scanActive = false;
    setScanStatus('Запускаем камеру…');
    try {
      await ensureStream(false);
    } catch (e) {
      if (run === scanRun) setScanStatus((e && e.message) || 'Нет доступа к камере', true);
      return;
    }
    if (run !== scanRun) return;
    bindVideos();

    detector = null;
    if ('BarcodeDetector' in window) {
      try { detector = new BarcodeDetector(); } catch { detector = null; }
    }
    if (!detector) setupZX();
    if (!detector && !zxReader) {
      setScanStatus('Сканер не загружен. Выполните npm install на сервере', true);
      return;
    }
    setScanStatus(state.enroll ? 'Покажите штрихкод или QR нового билета' : 'Поднесите штрихкод билета в рамку');
    scanActive = true;
    scanTick(run);
  }

  function stopTicketScan() {
    scanRun++;
    scanActive = false;
  }

  async function scanTick(run) {
    if (!scanActive || run !== scanRun) return;
    if (Date.now() < scanPauseUntil || document.hidden) {
      setTimeout(() => scanTick(run), 250);
      return;
    }
    const video = $('#scanVideo');
    let value = null;
    try {
      if (detector) {
        const codes = await detector.detect(video);
        if (codes && codes.length) value = codes[0].rawValue;
      } else {
        value = zxDecode(video);
      }
    } catch {
      /* пропускаем кадр */
    }
    if (!scanActive || run !== scanRun) return;
    if (value) {
      value = String(value).trim();
      // один и тот же билет подряд не отправляем чаще, чем раз в 8 секунд
      if (value && !(value === lastValue && Date.now() - lastAt < 8000)) {
        lastValue = value;
        lastAt = Date.now();
        scanPauseUntil = Date.now() + DENIED_MS + 300;
        if (navigator.vibrate) navigator.vibrate(60);
        setScanStatus(state.enroll ? 'Считываем билет…' : 'Проверяем билет…');
        if (state.enroll) {
          socket.emit('enroll:scan', value, (res) => {
            if (res && res.ok) { showEnrolled(); return; }
            setScanStatus((res && res.text) || 'Не удалось считать билет', true);
            statusBusyUntil = Date.now() + DENIED_MS;
            setTimeout(() => { if (shown === 'ticket') render(); }, DENIED_MS);
          });
          return;
        }
        socket.emit('auth:ticket', value, (res) => {
          if (res && res.ok) return; // оверлей «Дверь открыта» включится по событию
          setTimeout(() => { if (shown === 'ticket') setScanStatus('Поднесите штрихкод билета в рамку'); }, DENIED_MS);
          if (res && res.reason === 'rate') showDenied(res.text);
        });
      }
    }
    setTimeout(() => scanTick(run), detector ? 120 : 180);
  }

  // ───────────── QR для телефона ─────────────
  let qrTimer = null;
  let qrExp = 0;
  let qrLoading = false;

  function loadQR() {
    if (qrLoading) return;
    qrLoading = true;
    socket.emit('qr:create', location.origin, (res) => {
      qrLoading = false;
      if (!res || !res.ok) { $('#qrBox').textContent = 'Не удалось создать QR-код'; return; }
      $('#qrBox').innerHTML = res.svg;
      qrExp = Date.now() + res.expiresIn * 1000;
    });
  }
  function startQR() {
    stopQR();
    $('#qrBox').textContent = '…';
    qrExp = 0;
    loadQR();
    qrTimer = setInterval(() => {
      const left = Math.round((qrExp - Date.now()) / 1000);
      $('#qrLeft').textContent = left > 0 ? `QR-код обновится через ${left} с` : '';
      if (left <= 10) loadQR();
    }, 1000);
  }
  function stopQR() {
    clearInterval(qrTimer);
    qrTimer = null;
  }

  // ───────────── видеосвязь с администратором (WebRTC) ─────────────
  function closePeer(id) {
    const pc = peers.get(id);
    if (pc) { try { pc.close(); } catch {} }
    peers.delete(id);
    pendingIce.delete(id);
  }

  socket.on('camera:request', async ({ adminId }) => {
    try {
      await ensureStream(true);
    } catch (e) {
      socket.emit('camera:error', { to: adminId, message: (e && e.message) || 'Не удалось включить камеру' });
      return;
    }
    closePeer(adminId);
    const pc = new RTCPeerConnection(RTC_CONFIG);
    peers.set(adminId, pc);
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    pc.onicecandidate = (e) => { if (e.candidate) socket.emit('rtc:ice', { to: adminId, candidate: e.candidate }); };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (peers.get(adminId) === pc) { closePeer(adminId); maybeStopStream(); }
      }
    };
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      socket.emit('rtc:offer', { to: adminId, sdp: pc.localDescription });
    } catch {
      socket.emit('camera:error', { to: adminId, message: 'Ошибка видеосвязи' });
      closePeer(adminId);
    }
    updateCamChip();
  });

  async function flushIce(id) {
    const pc = peers.get(id);
    const list = pendingIce.get(id) || [];
    pendingIce.delete(id);
    for (const c of list) { try { await pc.addIceCandidate(c); } catch {} }
  }

  socket.on('rtc:answer', async ({ from, sdp }) => {
    const pc = peers.get(from);
    if (!pc) return;
    try {
      await pc.setRemoteDescription(sdp);
      await flushIce(from);
    } catch {}
  });

  socket.on('rtc:ice', async ({ from, candidate }) => {
    const pc = peers.get(from);
    if (!pc || !candidate) return;
    if (!pc.remoteDescription) {
      if (!pendingIce.has(from)) pendingIce.set(from, []);
      pendingIce.get(from).push(candidate);
      return;
    }
    try { await pc.addIceCandidate(candidate); } catch {}
  });

  socket.on('camera:release', ({ adminId }) => {
    closePeer(adminId);
    maybeStopStream();
  });

  // ───────────── звонок ─────────────
  async function startCall() {
    if (state.call || callPending || state.callsEnabled === false) return;
    callPending = true;
    try { await ensureStream(true); } catch { /* звоним и без камеры */ }
    socket.emit('call:start', (res) => {
      callPending = false;
      if (!res || !res.ok) {
        toast((res && res.text) || 'Не удалось позвонить');
        maybeStopStream();
        return;
      }
      clearTimeout(callTimer);
      callTimer = setTimeout(() => {
        if (state.call && !state.call.answered) cancelCall('Администратор не ответил');
      }, CALL_TIMEOUT_MS);
    });
  }

  function cancelCall(msg) {
    clearTimeout(callTimer);
    socket.emit('call:cancel');
    if (msg) toast(msg);
  }

  // ───────────── события сервера ─────────────
  socket.on('connect', () => { replaced = false; $('#conn').classList.remove('show'); });
  socket.on('disconnect', () => {
    $('#connSub').textContent = replaced ? 'Киоск открыт в другом окне' : 'Пробуем подключиться снова…';
    $('#conn').classList.add('show');
  });
  socket.on('connect_error', (err) => {
    $('#connSub').textContent = err.message === 'unauthorized' ? 'Неверный ключ киоска' : 'Нет связи с сервером';
    $('#conn').classList.add('show');
  });
  socket.on('kiosk:replaced', () => { replaced = true; });

  socket.on('state', (s) => {
    const hadRequest = !!state.authRequest;
    state = s;
    if (window.Theme) Theme.applyKiosk(s.prefs);
    if (!state.call) clearTimeout(callTimer);
    if (hadRequest && !state.authRequest) userScreen = 'menu';
    render();
    touch();
    if (!state.call) maybeStopStream();
  });

  socket.on('door:granted', (g) => {
    userScreen = 'menu';
    showOpen(g);
    render();
  });

  socket.on('access:denied', ({ text }) => showDenied(text));
  socket.on('call:ended', ({ reason }) => {
    if (reason === 'admin') toast('Вызов завершён администратором');
    if (reason === 'disabled') toast('Звонки отключены администратором');
  });

  render();
})();
