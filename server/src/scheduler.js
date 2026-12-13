'use strict';
/**
 * 入库计划：服务启动扫描 + 定时发现新媒体。
 *
 * cfg.scan.schedule = { onStart, mode: 'off'|'interval'|'daily', intervalMinutes, dailyTime }
 * - onStart：启动后扫描 enabled 且 scanOnStart 的媒体库
 * - interval：每隔 intervalMinutes 分钟扫描一次所有启用的媒体库
 * - daily：每天 dailyTime（HH:MM）扫描一次
 * 扫描期间同一媒体库不会重入（Scanner.scanLibrary 自带互斥）。
 */

const MIN_INTERVAL_MINUTES = 5;

class ScanScheduler {
  constructor(cfg, scanner, log) {
    this.cfg = cfg;
    this.scanner = scanner;
    this.log = log;
    this.timer = null;
    this.nextAt = 0;
    this.lastRunAt = 0;
    this.lastReason = '';
    this.running = false;
  }

  get schedule() {
    const s = (this.cfg.scan && this.cfg.scan.schedule) || {};
    return {
      onStart: s.onStart !== false,
      mode: ['off', 'interval', 'daily'].includes(s.mode) ? s.mode : 'off',
      intervalMinutes: Math.max(MIN_INTERVAL_MINUTES, Number(s.intervalMinutes) || 360),
      dailyTime: /^\d{1,2}:\d{2}$/.test(String(s.dailyTime || '')) ? String(s.dailyTime) : '03:00',
    };
  }

  status() {
    const s = this.schedule;
    return {
      ...s,
      nextAt: this.nextAt,
      lastRunAt: this.lastRunAt,
      lastReason: this.lastReason,
      running: this.running,
    };
  }

  start(opts = {}) {
    this.stop();
    const s = this.schedule;
    if (s.onStart || opts.scanAll) {
      this._scanAll(opts.scanAll ? '手动启动扫描' : '启动扫描', { onStart: !opts.scanAll, force: !!opts.force });
    }
    this._arm();
    return this.status();
  }

  /** 保存设置后重新排期（不重复触发启动扫描） */
  reload() {
    this.stop();
    this._arm();
    return this.status();
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextAt = 0;
  }

  _arm() {
    const s = this.schedule;
    if (s.mode === 'off') return;
    let delay;
    if (s.mode === 'interval') {
      delay = s.intervalMinutes * 60 * 1000;
    } else {
      delay = this._msUntilDaily(s.dailyTime);
    }
    this.nextAt = Date.now() + delay;
    this.timer = setTimeout(() => {
      this._scanAll(s.mode === 'interval' ? `定时扫描（每 ${s.intervalMinutes} 分钟）` : `每日定时扫描（${s.dailyTime}）`);
      this._arm();
    }, Math.max(1000, delay));
    if (this.timer.unref) this.timer.unref();
  }

  _msUntilDaily(hhmm) {
    const [h, m] = hhmm.split(':').map((x) => Number(x));
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h || 0, m || 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  }

  async _scanAll(reason, opts = {}) {
    if (this.running) {
      this.log.info('上一次定时扫描还没结束，跳过本次', reason);
      return;
    }
    const libs = (this.cfg.libraries || []).filter((l) => l.enabled !== false && (!opts.onStart || l.scanOnStart !== false));
    if (!libs.length) return;
    this.running = true;
    this.lastRunAt = Date.now();
    this.lastReason = reason;
    this.log.info(`入库计划触发：${reason}，共 ${libs.length} 个媒体库`);
    try {
      for (const lib of libs) {
        try {
          const st = this.scanner.getState(lib.id);
          if (st && ['running', 'paused', 'stopping'].includes(st.status)) {
            this.log.info('跳过正在扫描的媒体库', lib.name);
            continue;
          }
          await this.scanner.scanLibrary(lib, { force: !!opts.force });
        } catch (e) {
          this.log.warn('定时扫描失败', lib.name, e.message);
        }
      }
    } finally {
      this.running = false;
    }
  }
}

module.exports = { ScanScheduler, MIN_INTERVAL_MINUTES };
