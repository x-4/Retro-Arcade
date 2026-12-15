'use strict';
// 全局运行状态与故障告警总线（各模块共享）

const { log } = require('./log');

const stats = {
  total: 0,
  up: 0,
  down: 0,
  arcadeDown: 0,
  authFail: 0,
  rejected: 0,
  draining: false,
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

function fmtBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + u[i];
}

module.exports = { stats, alerts, recordAlert, fmtBytes };
