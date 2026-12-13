'use strict';
const fs = require('node:fs');
const path = require('node:path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

class Logger {
  constructor(opts = {}) {
    this.level = typeof opts.level === 'number' ? opts.level : (LEVELS[opts.level || 'info'] || 20);
    this.file = opts.file || null;
    this.tag = opts.tag || 'server';
    this._state = opts.state || { stream: opts.stream || null, lines: 0 };
    this.maxBytes = opts.maxBytes || 20 * 1024 * 1024;
    if (this.file && !this.stream) this._open();
  }

  get stream() { return this._state.stream; }
  set stream(v) { this._state.stream = v; }

  _open() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      this.stream = fs.createWriteStream(this.file, { flags: 'a' });
    } catch { this.stream = null; }
  }

  _rotateIfNeeded() {
    if (!this.stream || !this.file || (++this._state.lines % 200) !== 0) return;
    try {
      const st = fs.statSync(this.file);
      if (st.size < this.maxBytes) return;
      this.stream.end();
      fs.renameSync(this.file, this.file + '.1');
      this._open();
    } catch { /* 日志轮转失败不阻断服务 */ }
  }

  _write(level, args) {
    if (LEVELS[level] < this.level) return;
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const line = `[${ts}] [${level.toUpperCase()}] [${this.tag}] ` + args.map((a) => {
      if (typeof a === 'string') return a;
      if (a instanceof Error) return a.stack || a.message;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' ');
    const out = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
    out.write(line + '\n');
    if (this.stream) { this.stream.write(line + '\n'); this._rotateIfNeeded(); }
  }

  debug(...a) { this._write('debug', a); }
  info(...a) { this._write('info', a); }
  warn(...a) { this._write('warn', a); }
  error(...a) { this._write('error', a); }
  child(tag) { return new Logger({ level: this.level, file: this.file, tag, state: this._state, maxBytes: this.maxBytes }); }
}

module.exports = { Logger };
