'use strict';
// Туннель Cloudflare (быстрый, без аккаунта): даёт настоящий https-адрес для планшетов и телефонов.

const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const URL_RE = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i;

// Ищет cloudflared: рядом с программой (ресурсы сборки), в папке данных, в PATH
function findBinary(dirs, platform = process.platform) {
  const names = platform === 'win32' ? ['cloudflared.exe'] : ['cloudflared'];
  for (const d of dirs) {
    for (const n of names) {
      const f = path.join(d, n);
      try { if (fs.statSync(f).isFile() && fs.statSync(f).size > 1024) return f; } catch { /* нет */ }
    }
  }
  const sep = platform === 'win32' ? ';' : ':';
  for (const d of String(process.env.PATH || '').split(sep)) {
    if (!d) continue;
    for (const n of names) {
      const f = path.join(d, n);
      try { if (fs.statSync(f).isFile()) return f; } catch { /* нет */ }
    }
  }
  return null;
}

class Tunnel extends EventEmitter {
  constructor() {
    super();
    this.child = null;
    this.state = 'off'; // off | starting | on | error
    this.url = '';
    this.error = '';
    this._want = false;
    this._tries = 0;
  }

  _set(state, extra = {}) {
    this.state = state;
    if ('url' in extra) this.url = extra.url;
    if ('error' in extra) this.error = extra.error;
    this.emit('change', this.snapshot());
  }

  snapshot() {
    return { state: this.state, url: this.url, error: this.error };
  }

  // target: адрес сервера на этом компьютере, например http://localhost:3000
  start(binary, target, { insecure = false } = {}) {
    if (this.child) return;
    if (!binary) {
      this._set('error', { url: '', error: 'Файл cloudflared не найден. Скачайте его (инструкция в README) и положите в папку bin рядом с данными' });
      return;
    }
    this._want = true;
    this._binary = binary;
    this._target = target;
    this._insecure = insecure;
    this._tries = 0;
    this._spawn();
  }

  _spawn() {
    const args = ['tunnel', '--no-autoupdate', '--url', this._target];
    if (this._insecure) args.push('--no-tls-verify');
    this._set('starting', { url: '', error: '' });

    let child;
    try {
      child = spawn(this._binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      this._want = false;
      return this._set('error', { url: '', error: `Не удалось запустить cloudflared: ${e.message}` });
    }
    this.child = child;
    let buf = '';
    const onData = (d) => {
      buf = (buf + d).slice(-4000);
      if (this.state !== 'on') {
        const m = buf.match(URL_RE);
        if (m) {
          this._tries = 0;
          this._set('on', { url: m[0], error: '' });
        }
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData); // cloudflared пишет журнал в stderr

    child.on('error', (e) => {
      if (this.child !== child) return;
      this.child = null;
      this._want = false;
      this._set('error', { url: '', error: `Не удалось запустить cloudflared: ${e.message}` });
    });
    child.on('exit', (code) => {
      if (this.child !== child) return; // уже остановлен или заменён новым
      this.child = null;
      if (!this._want) return this._set('off', { url: '', error: '' });
      // упал сам: пробуем ещё 3 раза
      if (this._tries < 3) {
        this._tries++;
        this._set('starting', { url: '', error: '' });
        setTimeout(() => { if (this._want && !this.child) this._spawn(); }, 2000 * this._tries);
      } else {
        this._want = false;
        this._set('error', { url: '', error: `Туннель остановился (код ${code}). Проверьте интернет и попробуйте снова` });
      }
    });
  }

  stop() {
    this._want = false;
    const c = this.child;
    this.child = null;
    if (c) { try { c.kill(); } catch { /* уже завершён */ } }
    this._set('off', { url: '', error: '' });
  }
}

module.exports = { Tunnel, findBinary, URL_RE };
