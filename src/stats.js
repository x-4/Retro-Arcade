'use strict';
// 全局运行状态、统一后台定时器生命周期管理与内存水位准入熔断器（各模块共享）

const { CFG } = require('./config');
const { log } = require('./log');

const stats = {
  total: 0,
  up: 0,
  down: 0,
  arcadeDown: 0,
  authFail: 0,
  rejected: 0,
  draining: false,
  memPressure: false,
  started: Date.now(),
  selfCheckOk: true,
  selfCheckFails: 0,
  lastSelfCheckAt: Date.now(),
  alertsTotal: 0,
};

const MAX_ALERTS = 50;
const alerts = [];

function recordAlert(level, component, message) {
  stats.alertsTotal++;
  const entry = {
    ts: new Date().toISOString(),
    level,
    component,
    message: String(message || ''),
  };
  alerts.push(entry);
  if (alerts.length > MAX_ALERTS) alerts.shift();
  log(level === 'error' ? 'error' : 'info', `[ALERT][${component}] ${entry.message}`);
  return entry;
}

// 统一后台巡检定时器与退出清理钩子注册表：--check 预检零定时器开销，优雅停机一键清理全部后台循环
const bgTimers = new Set();
const bgCleanups = new Set();
const IS_CHECK_ONLY = process.argv.includes('--check');

function registerInterval(fn, ms) {
  if (IS_CHECK_ONLY) return null;
  const t = setInterval(fn, ms);
  t.unref();
  bgTimers.add(t);
  return t;
}

function registerCleanup(fn) {
  if (typeof fn === 'function') bgCleanups.add(fn);
}

function stopBackgroundLoops() {
  for (const t of bgTimers) clearInterval(t);
  bgTimers.clear();
  for (const fn of bgCleanups) {
    try { fn(); } catch {}
  }
  bgCleanups.clear();
}

// 2 秒缓存的高性能内存水位准入判断：超软阈值立即异步触发空闲回收，超硬阈值 (88% cgroup) 暂时熔断新连接准入防 OOM
let cachedRssMB = 0;
let lastRssSampleAt = 0;
let lastReclaimAt = 0;
let reclaimHook = null;

function setReclaimHook(fn) {
  reclaimHook = typeof fn === 'function' ? fn : null;
}

function checkMemoryOverload() {
  const now = Date.now();
  if (now - lastRssSampleAt >= 2000) {
    lastRssSampleAt = now;
    cachedRssMB = Math.round(process.memoryUsage.rss() / 1048576);
  }
  const softLimit = CFG.maxRssMB || 512;
  const hardLimit = CFG.hardRssMB || Math.max(softLimit + 64, 768);
  if (cachedRssMB > softLimit && reclaimHook && now - lastReclaimAt >= 5000) {
    lastReclaimAt = now;
    try { reclaimHook(cachedRssMB, softLimit); } catch {}
    cachedRssMB = Math.round(process.memoryUsage.rss() / 1048576);
  }
  stats.memPressure = cachedRssMB > hardLimit;
  return stats.memPressure;
}

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + u[i];
}

module.exports = {
  stats,
  alerts,
  recordAlert,
  fmtBytes,
  bgTimers,
  registerInterval,
  registerCleanup,
  stopBackgroundLoops,
  setReclaimHook,
  checkMemoryOverload,
};
