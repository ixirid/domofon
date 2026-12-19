'use strict';
// Запуск сервера домофона отдельным процессом: перезапуск без выхода из программы,
// журнал в файл, автоперезапуск при падении, корректное сохранение базы при остановке.

const { fork } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const MAX_LINES = 300;
const START_TIMEOUT = 30000; // первый запуск создаёт сертификат, это может занять время
const STOP_TIMEOUT = 5000;

class ServerProc extends EventEmitter {
  // opts: { serverPath, logFile, execPath? }
  constructor(opts) {
    super();
    this.serverPath = opts.serverPath;
    this.logFile = opts.logFile;
    this.execPath = opts.execPath || process.execPath;
    this.child = null;
    this.status = 'stopped'; // stopped | starting | running | error
    this.info = null; // сообщение ready от сервера
    this.lastError = null; // { code, message }
    this.lines = [];
    this.crashes = [];
    this.wantRun = false;
    this._env = null;
    this._log = null;
  }

  _setStatus(s) {
    this.status = s;
    this.emit('status', s);
  }

  _openLog() {
    if (this._log) return;
    try {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      // при запуске слишком большой журнал начинаем заново
      try { if (fs.statSync(this.logFile).size > 2 * 1024 * 1024) fs.renameSync(this.logFile, this.logFile + '.old'); } catch { /* нет файла */ }
      this._log = fs.createWriteStream(this.logFile, { flags: 'a' });
      this._log.on('error', () => { this._log = null; });
    } catch {
      this._log = null;
    }
  }

  _write(text) {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trimEnd();
      if (!line) continue;
      this.lines.push(line);
      if (this.lines.length > MAX_LINES) this.lines.shift();
      if (this._log) this._log.write(`${ts} ${line}\n`);
    }
  }

  tail(n = 30) {
    return this.lines.slice(-n);
  }

  // Запускает сервер. Возвращает Promise с сообщением ready, при неудаче отклоняет { code, message }.
  start(env) {
    if (this.child) return Promise.reject({ code: 'BUSY', message: 'Сервер уже запущен' });
    this.wantRun = true;
    this._env = env;
    return this._spawn();
  }

  _spawn() {
    this._openLog();
    this.info = null;
    this.lastError = null;
    this._setStatus('starting');
    this._write('— запуск сервера —');

    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };

      let child;
      try {
        child = fork(this.serverPath, [], { env: this._env, execPath: this.execPath, silent: true, windowsHide: true });
      } catch (e) {
        this.lastError = { code: 'SPAWN', message: e.message };
        this._setStatus('error');
        return reject(this.lastError);
      }
      this.child = child;

      child.stdout && child.stdout.on('data', (d) => this._write(d));
      child.stderr && child.stderr.on('data', (d) => this._write(d));

      const timer = setTimeout(() => {
        this.lastError = { code: 'TIMEOUT', message: 'Сервер не ответил за 30 секунд' };
        this._write(this.lastError.message);
        this.wantRun = false;
        try { child.kill(); } catch { /* уже завершён */ }
        done(reject, this.lastError);
      }, START_TIMEOUT);

      child.on('message', (m) => {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'ready') {
          this.info = m;
          this._setStatus('running');
          this.emit('ready', m);
          done(resolve, m);
        } else if (m.type === 'error') {
          this.lastError = { code: m.code || 'ERR', message: m.message || 'Ошибка сервера', port: m.port };
          this.wantRun = false; // ошибка запуска не лечится повтором
        }
      });

      child.on('error', (e) => {
        this.lastError = this.lastError || { code: 'SPAWN', message: e.message };
      });

      child.on('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        this._write(`— сервер остановлен (код ${code}${signal ? `, сигнал ${signal}` : ''}) —`);
        const wasRunning = this.status === 'running';

        if (!settled) {
          this.lastError = this.lastError || { code: 'EXIT', message: `Сервер завершился при запуске (код ${code})` };
          this._setStatus('error');
          return done(reject, this.lastError);
        }
        if (this._stopping) return; // обычная остановка
        if (wasRunning && this.wantRun) return this._crash(code);
        this._setStatus(this.lastError ? 'error' : 'stopped');
      });
    });
  }

  // Неожиданное завершение: до 5 перезапусков за минуту
  _crash(code) {
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < 60000);
    this.crashes.push(now);
    if (this.crashes.length > 5) {
      this.lastError = { code: 'CRASH', message: 'Сервер падает слишком часто и остановлен. Смотрите журнал сервера' };
      this.wantRun = false;
      this._setStatus('error');
      this.emit('failed', this.lastError);
      return;
    }
    this._setStatus('starting');
    this.emit('crash', code);
    setTimeout(() => {
      if (!this.wantRun || this.child) return;
      this._spawn().catch(() => { /* статус уже выставлен */ });
    }, Math.min(1000 * this.crashes.length, 5000));
  }

  // Мягкая остановка: сервер сохраняет базу и выходит сам, иначе принудительно
  stop() {
    this.wantRun = false;
    const child = this.child;
    if (!child) {
      if (this.status !== 'error') this._setStatus('stopped');
      return Promise.resolve();
    }
    this._stopping = true;
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(kill);
        this._stopping = false;
        this.child = null;
        this._setStatus('stopped');
        resolve();
      };
      const kill = setTimeout(() => {
        this._write('сервер не ответил на остановку, завершаем принудительно');
        try { child.kill(); } catch { /* уже завершён */ }
      }, STOP_TIMEOUT);
      child.once('exit', finish);
      try {
        if (child.connected) child.send({ type: 'shutdown' });
        else child.kill();
      } catch {
        try { child.kill(); } catch { /* уже завершён */ }
      }
    });
  }

  async restart(env) {
    await this.stop();
    this.crashes = [];
    return this.start(env || this._env);
  }

  send(msg) {
    if (this.child && this.child.connected) {
      try { this.child.send(msg); return true; } catch { return false; }
    }
    return false;
  }

  close() {
    if (this._log) { try { this._log.end(); } catch { /* закрыт */ } this._log = null; }
  }
}

module.exports = { ServerProc };
