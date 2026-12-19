'use strict';
// 启动与自治守护中枢：配置检查、监听绑定、本地回环自检看门狗、内存水位保护与优雅停机

const http = require('http');
const os = require('os');
const { CFG, BASE, uuidSource, EDGE, checkConfig } = require('./config');
const { log } = require('./log');
const { stats, recordAlert, registerInterval, stopBackgroundLoops, setReclaimHook } = require('./stats');
const { registry } = require('./channel');
const { sessions, closedSessions } = require('./session');
const { dnsCache } = require('./netutil');
const { createServer } = require('./server');
const { startEdge, stopEdge, stopEdgeSync } = require('./edge');
const { flushBoardSync } = require('./arcade');

const errTimes = [];
function onFatalish(kind, e) {
  recordAlert('error', kind, e && e.message ? e.message : String(e));
  const now = Date.now();
  errTimes.push(now);
  while (errTimes.length && now - errTimes[0] > 60000) errTimes.shift();
  if (errTimes.length > 20) {
    recordAlert('error', 'process-guard', '1 分钟内未捕获异常超过 20 次，保存数据并触发重启恢复');
    stopBackgroundLoops();
    stopEdgeSync();
    flushBoardSync();
    process.exit(1);
  }
}

let shuttingDown = false;
function shutdown(server, sig) {
  if (shuttingDown) { log('info', '再次收到信号，立即退出'); stopBackgroundLoops(); stopEdgeSync(); flushBoardSync(); process.exit(0); }
  shuttingDown = true;
  stats.draining = true;
  log('info', `收到 ${sig}，优雅退出（最多等待 ${CFG.shutdownGraceMs / 1000} 秒让现有连接结束）`);
  flushBoardSync();

  // 分阶段排空：子进程 --grace-period 为 3s，主进程给足 4.5s 等待其优雅摘流（消除 3.2s < 4s 强杀倒挂），回环缓冲 800ms 后关闭监听
  const edgeStopP = Promise.resolve(stopEdge(4500));
  const preCloseWait = EDGE.enabled
    ? Promise.race([edgeStopP, new Promise((r) => setTimeout(r, 800).unref())])
    : Promise.resolve();

  const drainP = preCloseWait.then(() => {
    try { server.close(); } catch {}
    return new Promise((resolve) => {
      if (registry.size === 0) return resolve();
      const iv = setInterval(() => {
        if (registry.size === 0) { clearInterval(iv); resolve(); }
      }, 200);
      iv.unref();
      const gt = setTimeout(() => {
        clearInterval(iv);
        for (const t of [...registry]) t.destroy(true);
        for (const x of [...sessions.values()]) x.close();
        resolve();
      }, CFG.shutdownGraceMs);
      gt.unref();
    });
  });

  Promise.allSettled([edgeStopP, drainP]).then(() => {
    stopBackgroundLoops();
    flushBoardSync();
    setTimeout(() => process.exit(0), 100).unref();
  });
}

// 双栈自适应监听绑定：优先绑定 '::' (IPv4+IPv6 双栈)，若内核禁用 IPv6 则无感回退至 '0.0.0.0'
function listenWithFallback(server, onReady) {
  const tryBind = (host) => {
    const onBindErr = (e) => {
      server.removeListener('listening', onListening);
      if (host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(e && e.code)) {
        CFG.listen = '0.0.0.0';
        tryBind('0.0.0.0');
        return;
      }
      recordAlert('error', 'server', e ? e.message : 'listen failed');
      process.exit(1);
    };
    const onListening = () => {
      server.removeListener('error', onBindErr);
      server.on('error', (e) => { recordAlert('error', 'server', e.message); process.exit(1); });
      if (onReady) onReady();
    };
    server.once('error', onBindErr);
    server.once('listening', onListening);
    if (host === '::') {
      server.listen({ port: CFG.port, host: '::', ipv6Only: false });
    } else {
      server.listen(CFG.port, host);
    }
  };
  tryBind(CFG.listen || '::');
}

function reclaimIdleMemory(rssMB, limitMB) {
  recordAlert('warn', 'memory-guard', `内存占用偏高 (${rssMB}MB/${limitMB}MB)，执行主动空闲回收`);
  const now = Date.now();
  for (const s of sessions.values()) {
    if (!s.isAuth()) s.close();
  }
  for (const ch of registry) {
    if (now - ch.lastActive > 30000) ch.destroy(false);
  }
  for (const [id, exp] of closedSessions) {
    if (exp <= now) closedSessions.delete(id);
  }
  for (const [h, e] of dnsCache) {
    if ((e.staleExp || e.exp) <= now) dnsCache.delete(h);
  }
  while (dnsCache.size > 256) dnsCache.delete(dnsCache.keys().next().value);
  if (typeof global.gc === 'function') {
    try { global.gc(); } catch {}
  }
}

// 本地回环存活探测与内存水位保护看门狗（适配低配 CPU 限频平台，避免繁忙误杀）
function startSelfWatchdog(server) {
  const interval = CFG.selfCheckIntervalMs || 30000;
  const maxRssMB = CFG.maxRssMB || Math.min(768, Math.max(256, Math.floor((os.totalmem() / 1048576) * 0.75)));
  let lastTrafficBytes = stats.up + stats.down;
  setReclaimHook(reclaimIdleMemory);

  registerInterval(() => {
    if (shuttingDown || stats.draining) return;

    // 1) 内存高水位保护：基于真实 cgroup/物理内存自适应阈值主动清理最老的未鉴权会话与长空闲通道
    const rssMB = Math.round(process.memoryUsage.rss() / 1048576);
    if (rssMB > maxRssMB) {
      reclaimIdleMemory(rssMB, maxRssMB);
    }

    // 2) 监听套接字状态自检：若意外失联则自动重新绑定监听
    if (!server.listening) {
      recordAlert('warn', 'server-watchdog', '检测到主监听器未处于监听状态，尝试自动恢复绑定');
      try {
        if (CFG.listen === '::') server.listen({ port: CFG.port, host: '::', ipv6Only: false });
        else server.listen(CFG.port, CFG.listen);
      } catch {}
    }

    // 3) 本地 HTTP /healthz 回路探测（10s 超时容忍低配容器短暂 GC/CPU 限频；probeDone 去重避免 timeout -> destroy -> error 双重计数）
    const probeHost = CFG.listen === '0.0.0.0' || CFG.listen === '::' || !CFG.listen ? '127.0.0.1' : CFG.listen;
    let probeDone = false;
    const failOnce = (reason) => {
      if (probeDone) return;
      probeDone = true;
      onSelfCheckFail(reason);
    };
    const req = http.get({ host: probeHost, port: CFG.port, path: '/healthz', timeout: 10000 }, (res) => {
      probeDone = true;
      res.resume();
      stats.lastSelfCheckAt = Date.now();
      lastTrafficBytes = stats.up + stats.down;
      if (res.statusCode === 200) {
        if (!stats.selfCheckOk) {
          log('info', '✔ 本地服务自检已恢复正常');
        }
        stats.selfCheckOk = true;
        stats.selfCheckFails = 0;
      } else {
        onSelfCheckFail(`unexpected status ${res.statusCode}`);
      }
    });
    req.on('timeout', () => { req.destroy(); failOnce('loopback probe timeout'); });
    req.on('error', (e) => failOnce(e.message));
  }, interval);

  function onSelfCheckFail(reason) {
    if (shuttingDown || stats.draining) return;
    const curTrafficBytes = stats.up + stats.down;
    const hasActiveTraffic = curTrafficBytes > lastTrafficBytes;
    lastTrafficBytes = curTrafficBytes;
    stats.lastSelfCheckAt = Date.now();
    // 若监听器仍在工作且期间存在真实流量推进，说明进程只是高负载忙碌而非假死，跳过致命计数防止误杀在线连接
    if (server.listening && hasActiveTraffic) {
      recordAlert('warn', 'selfcheck', `本地探测延迟 (${reason})，但监听器正常且存在活跃流量，跳过重启计数`);
      return;
    }
    stats.selfCheckOk = false;
    stats.selfCheckFails++;
    recordAlert('warn', 'selfcheck', `本地回环存活探测失败 (#${stats.selfCheckFails}): ${reason}`);
    if (stats.selfCheckFails >= 6) {
      recordAlert('error', 'selfcheck', '连续 6 次本地存活探测失败，保存排行榜并退出以触发守护重启');
      stopBackgroundLoops();
      stopEdgeSync();
      flushBoardSync();
      process.exit(1);
    }
  }
}

function main() {
  const problems = checkConfig();
  if (process.argv.includes('--check')) {
    if (problems.length) { problems.forEach((x) => console.error('✗ ' + x)); process.exit(1); }
    console.log('✓ 配置有效');
    process.exit(0);
  }
  if (problems.some((x) => !x.startsWith('TOKEN'))) { problems.forEach((x) => console.error('✗ ' + x)); process.exit(1); }

  process.on('uncaughtException', (e) => onFatalish('uncaughtException', e));
  process.on('unhandledRejection', (e) => onFatalish('unhandledRejection', e));

  const server = createServer();
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => shutdown(server, sig));
  listenWithFallback(server, () => {
    const dispHost = (CFG.listen === '0.0.0.0' || CFG.listen === '::') ? 'localhost' : CFG.listen;
    console.log('═══════════════ NEON PIXEL ARCADE 服务已启动 ═══════════════');
    console.log(`监听:   ${CFG.listen === '::' ? '[::]' : CFG.listen}:${CFG.port}  (HTTP: http/1.1 + h2c)`);
    console.log(`站点:   http://${dispHost}:${CFG.port}/  (复古街机六合一: 贪吃蛇 / 打砖块 / 星际战机 / 赛博疾行 / 俄罗斯方块 / 吃豆迷宫)`);
    console.log(`接口:   ${BASE === '/' ? '/' : BASE.slice(0, -1)}`);
    const file = uuidSource.replace(/^(file|new):/, '');
    const srcNote = uuidSource === 'env' ? '环境变量 UUID' :
      uuidSource.startsWith('file:') ? file :
      uuidSource.startsWith('new:') ? `已自动生成并持久化至 ${file}` : '内存临时凭证';
    console.log(`凭证:   已加载 (${srcNote})`);
    if (EDGE.enabled) {
      console.log(`边缘同步: 已启用 (实例 ${EDGE.nodeId})`);
      if (!['', '::', '0.0.0.0', '127.0.0.1', '::1'].includes(CFG.listen)) {
        recordAlert('warn', 'stage-sync', `当前 LISTEN=${CFG.listen} 非通配或回环地址，若远端配置回源 localhost/127.0.0.1 可能无法连通`);
      }
      if (CFG.port !== 8080) {
        log('info', `[stage-sync] 提示: 当前监听非默认端口 PORT=${CFG.port}，请确认远端控制台回源端口与其一致`);
      }
    } else if (EDGE.error) {
      console.log('边缘同步: 未启用 — ' + EDGE.error);
    }
    console.log('健康探针: GET /healthz  就绪探针: GET /readyz');
    console.log('════════════════════════════════════════════════════════════');
    if (Number(process.env.WEB_CONCURRENCY || process.env.PM2_INSTANCES || 1) > 1) {
      recordAlert('warn', 'runtime', '检测到多进程并发实例环境变量 > 1；有状态帧序列会话要求单实例运行 (Replicas = 1)');
    }
    startSelfWatchdog(server);
    if (EDGE.enabled) startEdge();
  });
}

module.exports = { main, shutdown };
