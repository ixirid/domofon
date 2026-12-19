(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const session = new URLSearchParams(location.search).get('s') || '';
  const views = ['load', 'invalid', 'home', 'scan', 'check', 'result'];

  function view(name) {
    views.forEach((v) => { $('#v-' + v).hidden = v !== name; });
  }

  let stream = null;
  let scanning = false;
  let busy = false;
  let detector = null;
  let zxReader = null;
  let zxHints = null;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  // ───────────── проверка сессии ─────────────
  async function init() {
    if (!session) return view('invalid');
    try {
      const r = await fetch('/api/session?s=' + encodeURIComponent(session)).then((x) => x.json());
      view(r.ok ? 'home' : 'invalid');
    } catch {
      view('invalid');
    }
  }

  // ───────────── сканер ─────────────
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
    canvas.width = Math.round(vw * scale);
    canvas.height = Math.round(vh * scale);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    try {
      const Z = window.ZXing;
      const lum = new Z.HTMLCanvasElementLuminanceSource(canvas);
      const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(lum));
      return zxReader.decode(bmp, zxHints).getText();
    } catch {
      return null; // штрихкод в кадре не найден
    }
  }

  async function startScan() {
    busy = false;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return showError('Камера недоступна на этой странице. Откройте ссылку по https.');
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch {
      return showError('Нет доступа к камере. Разрешите камеру в настройках браузера и попробуйте снова.');
    }
    const video = $('#video');
    video.srcObject = stream;
    try { await video.play(); } catch {}
    view('scan');

    detector = null;
    if ('BarcodeDetector' in window) {
      try { detector = new BarcodeDetector(); } catch { detector = null; }
    }
    if (!detector) setupZX();
    if (!detector && !zxReader) {
      stopCamera();
      return showError('Сканер недоступен в этом браузере. Попробуйте Safari или Chrome.');
    }

    scanning = true;
    loop();
  }

  async function loop() {
    if (!scanning) return;
    const video = $('#video');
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
    if (value && scanning) {
      if (navigator.vibrate) navigator.vibrate(80);
      stopCamera();
      submit(String(value).trim());
      return;
    }
    setTimeout(loop, 150);
  }

  function stopCamera() {
    scanning = false;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null;
    $('#video').srcObject = null;
  }

  // ───────────── отправка ─────────────
  async function submit(ticket) {
    if (busy || !ticket) return;
    busy = true;
    view('check');
    let r;
    try {
      r = await fetch('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session, ticket }),
      }).then((x) => x.json());
    } catch {
      r = { ok: false, text: 'Нет связи с сервером' };
    }
    showResult(r);
  }

  const OK_ICON = '<svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#2ee59d" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const ERR_ICON = '<svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#ff5c7a" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6l12 12M18 6L6 18"/></svg>';

  function showResult(r) {
    const circle = $('#resCircle');
    if (r.ok) {
      circle.className = 'circle ok';
      circle.innerHTML = OK_ICON;
      $('#resTitle').textContent = r.name ? `Добро пожаловать, ${r.name}!` : 'Добро пожаловать!';
      $('#resSub').textContent =
        'Дверь открыта.' + (r.usesLeft === null || r.usesLeft === undefined ? '' : ` Осталось проходов по билету: ${r.usesLeft}.`);
      $('#btnRetry').hidden = true;
    } else {
      circle.className = 'circle err';
      circle.innerHTML = ERR_ICON;
      $('#resTitle').textContent = 'Доступ запрещён';
      $('#resSub').textContent = r.text || 'Не удалось проверить билет';
      // при устаревшей ссылке повтор бессмыслен
      $('#btnRetry').hidden = r.reason === 'bad_session';
    }
    view('result');
  }

  function showError(text) {
    stopCamera();
    showResult({ ok: false, text });
  }

  // ───────────── кнопки ─────────────
  $('#btnStart').addEventListener('click', startScan);
  $('#btnStop').addEventListener('click', () => { stopCamera(); view('home'); });
  $('#btnRetry').addEventListener('click', () => { busy = false; view('home'); });

  window.addEventListener('pagehide', stopCamera);
  init();
})();
