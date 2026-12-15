'use strict';
// 运行状态快照 + Prometheus 指标导出 + 内嵌式复古像素管理控制台 + 周期性统计日志

const { monitorEventLoopDelay } = require('perf_hooks');
const { CFG } = require('./config');
const { log } = require('./log');
const { stats, alerts, fmtBytes, registerInterval, registerCleanup } = require('./stats');
const { authFails } = require('./security');
const { registry } = require('./channel');
const { sessions, getTotalReserved } = require('./session');
const { getDohHealth } = require('./netutil');
const { edgeStatus } = require('./edge');

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
if (!process.argv.includes('--check')) {
  loopDelay.enable();
  registerCleanup(() => { try { loopDelay.disable(); } catch {} });
}

function currentLoopLagMs() {
  if (!loopDelay || loopDelay.count === 0) return 0;
  const ms = (loopDelay.percentile(99) - 20e6) / 1e6;
  return ms > 0 && Number.isFinite(ms) ? Number(ms.toFixed(2)) : 0;
}

function snapshot() {
  const edge = edgeStatus();
  return {
    uptimeSec: Math.round((Date.now() - stats.started) / 1000),
    draining: stats.draining,
    selfCheck: {
      ok: stats.selfCheckOk,
      fails: stats.selfCheckFails,
      lastAt: stats.lastSelfCheckAt,
    },
    activeChannels: registry.size,
    sessions: sessions.size,
    totalChannels: stats.total,
    bytesUp: stats.up,
    bytesDown: stats.down,
    arcadeBytesDown: stats.arcadeDown,
    authFailures: stats.authFail,
    rejected: stats.rejected,
    banned: [...authFails.values()].filter((e) => e.until > Date.now()).length,
    alertsTotal: stats.alertsTotal,
    recentAlerts: alerts.slice(-10),
    rssMB: Math.round(process.memoryUsage.rss() / 1048576),
    bufferReservedBytes: getTotalReserved(),
    dohBypassed: getDohHealth().bypassed,
    eventLoopLagMs: currentLoopLagMs(),
    node: process.version,
    ...(edge.enabled ? { edge } : {}),
  };
}

function prometheusMetrics() {
  const s = snapshot();
  const edge = edgeStatus();
  const lines = [
    '# HELP arcade_uptime_seconds Server uptime in seconds',
    '# TYPE arcade_uptime_seconds gauge',
    `arcade_uptime_seconds ${s.uptimeSec}`,
    '# HELP arcade_draining Whether the server is draining connections for shutdown',
    '# TYPE arcade_draining gauge',
    `arcade_draining ${s.draining ? 1 : 0}`,
    '# HELP arcade_selfcheck_ok Whether local loopback liveness watchdog is healthy',
    '# TYPE arcade_selfcheck_ok gauge',
    `arcade_selfcheck_ok ${s.selfCheck.ok ? 1 : 0}`,
    '# HELP arcade_alerts_total Total fault alerts recorded since startup',
    '# TYPE arcade_alerts_total counter',
    `arcade_alerts_total ${s.alertsTotal}`,
    '# HELP arcade_active_channels Currently active realtime sync channels',
    '# TYPE arcade_active_channels gauge',
    `arcade_active_channels ${s.activeChannels}`,
    '# HELP arcade_active_sessions Currently active sync sessions',
    '# TYPE arcade_active_sessions gauge',
    `arcade_active_sessions ${s.sessions}`,
    '# HELP arcade_channels_total Total realtime channels created since startup',
    '# TYPE arcade_channels_total counter',
    `arcade_channels_total ${s.totalChannels}`,
    '# HELP arcade_bytes_up_total Total uplink bytes transferred',
    '# TYPE arcade_bytes_up_total counter',
    `arcade_bytes_up_total ${s.bytesUp}`,
    '# HELP arcade_bytes_down_total Total downlink bytes transferred',
    '# TYPE arcade_bytes_down_total counter',
    `arcade_bytes_down_total ${s.bytesDown}`,
    '# HELP arcade_auth_failures_total Total session authentication failures',
    '# TYPE arcade_auth_failures_total counter',
    `arcade_auth_failures_total ${s.authFailures}`,
    '# HELP arcade_rejected_requests_total Total rejected requests (banned IP or overloaded)',
    '# TYPE arcade_rejected_requests_total counter',
    `arcade_rejected_requests_total ${s.rejected}`,
    '# HELP arcade_banned_ips Currently banned client IPs',
    '# TYPE arcade_banned_ips gauge',
    `arcade_banned_ips ${s.banned}`,
    '# HELP process_resident_memory_bytes Resident memory size in bytes',
    '# TYPE process_resident_memory_bytes gauge',
    `process_resident_memory_bytes ${process.memoryUsage.rss()}`,
    '# HELP arcade_eventloop_lag_ms Event loop p99 scheduling lag in milliseconds',
    '# TYPE arcade_eventloop_lag_ms gauge',
    `arcade_eventloop_lag_ms ${s.eventLoopLagMs}`,
    '# HELP arcade_buffer_reserved_bytes Out-of-order session buffer bytes currently reserved',
    '# TYPE arcade_buffer_reserved_bytes gauge',
    `arcade_buffer_reserved_bytes ${s.bufferReservedBytes}`,
    '# HELP arcade_doh_bypassed Whether DoH circuit breaker is currently falling back to system DNS',
    '# TYPE arcade_doh_bypassed gauge',
    `arcade_doh_bypassed ${s.dohBypassed ? 1 : 0}`,
    '# HELP arcade_edge_enabled Whether edge sync worker supervision is enabled',
    '# TYPE arcade_edge_enabled gauge',
    `arcade_edge_enabled ${edge.enabled ? 1 : 0}`,
  ];
  if (edge.enabled) {
    lines.push(
      '# HELP arcade_edge_ready Whether the edge sync worker is ready',
      '# TYPE arcade_edge_ready gauge',
      `arcade_edge_ready ${edge.ready ? 1 : 0}`,
      '# HELP arcade_edge_ha_connections Active high-availability edge connections',
      '# TYPE arcade_edge_ha_connections gauge',
      `arcade_edge_ha_connections ${edge.haConnections || 0}`,
      '# HELP arcade_edge_requests_total Total requests routed through edge sync worker',
      '# TYPE arcade_edge_requests_total counter',
      `arcade_edge_requests_total ${edge.totalRequests || 0}`,
      '# HELP arcade_edge_request_errors_total Total upstream request errors reported by edge sync worker',
      '# TYPE arcade_edge_request_errors_total counter',
      `arcade_edge_request_errors_total ${edge.requestErrors || 0}`,
      '# HELP arcade_edge_restarts_total Total edge sync worker restarts',
      '# TYPE arcade_edge_restarts_total counter',
      `arcade_edge_restarts_total ${edge.restarts || 0}`
    );
  }
  return lines.join('\n') + '\n';
}

// 内嵌式复古像素 CRT 监控与配置导出面板（GET /api/v1/console/<UUID>）
function renderAdminHtml(uuidText, nonce = '') {
  const safeId = encodeURIComponent(uuidText);
  const nonceAttr = nonce ? ` nonce="${String(nonce).replace(/"/g, '')}"` : '';
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>NEON PIXEL // STAGE CONSOLE</title>
<style>
  :root{--bg:#05060c;--card:#0c0f1d;--cyan:#00f5d4;--pink:#ff2a85;--gold:#fee440;--text:#e2f1ff;}
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:var(--bg);color:var(--text);font-family:"JetBrains Mono",monospace;padding:20px;line-height:1.5}
  .wrap{max-width:960px;margin:0 auto}
  header{display:flex;justify-content:space-between;align-items:center;border-bottom:2px solid var(--cyan);padding-bottom:12px;margin-bottom:20px}
  h1{font-size:20px;color:var(--cyan);text-shadow:0 0 10px rgba(0,245,212,.5)}
  .badge{padding:4px 10px;border-radius:4px;font-size:12px;font-weight:bold;background:rgba(0,245,212,.15);color:var(--cyan);border:1px solid var(--cyan)}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:20px}
  .card{background:var(--card);border:1px solid rgba(0,245,212,.25);border-radius:6px;padding:14px}
  .card .lbl{font-size:11px;color:#8fa6cb;display:block}
  .card .val{font-size:20px;font-weight:bold;color:var(--gold);margin-top:4px;display:block}
  .panel{background:var(--card);border:1px solid rgba(155,93,229,.35);border-radius:6px;padding:16px;margin-bottom:18px}
  .panel h2{font-size:14px;color:var(--cyan);margin-bottom:10px}
  .btn-row{display:flex;flex-wrap:wrap;gap:10px;margin-top:8px}
  button{background:rgba(0,245,212,.12);color:var(--cyan);border:1px solid var(--cyan);padding:8px 14px;border-radius:4px;cursor:pointer;font-family:inherit;font-size:12px}
  button:hover{background:var(--cyan);color:#05060c;font-weight:bold}
  pre{background:#04050a;padding:10px;border-radius:4px;overflow-x:auto;font-size:12px;color:#a8ffef;border:1px solid rgba(255,255,255,.08);margin-top:10px}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th,td{text-align:left;padding:6px 8px;border-bottom:1px solid rgba(255,255,255,.07)}
  th{color:#8fa6cb}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>NEON PIXEL // STAGE TELEMETRY CONSOLE v2.2</h1>
    <span class="badge" id="statusBadge">SYNCING...</span>
  </header>
  <div class="grid">
    <div class="card"><span class="lbl">SELF-CHECK</span><span class="val" id="vSelf">--</span></div>
    <div class="card"><span class="lbl">EDGE SYNC</span><span class="val" id="vEdge">--</span></div>
    <div class="card"><span class="lbl">ACTIVE / TOTAL CHANNELS</span><span class="val" id="vChan">0 / 0</span></div>
    <div class="card"><span class="lbl">TRAFFIC (UP / DOWN)</span><span class="val" id="vTraffic">0B / 0B</span></div>
    <div class="card"><span class="lbl">UPTIME / RSS</span><span class="val" id="vSys">0s / 0MB</span></div>
  </div>
  <div class="panel">
    <h2>📈 实时网络流量波形示波器 (Live Traffic &amp; Oscilloscope)</h2>
    <canvas id="waveCanvas" width="920" height="90" style="width:100%;height:90px;background:#030408;border:1px solid rgba(0,245,212,.3);border-radius:4px;margin-top:6px;display:block;"></canvas>
    <div style="display:flex;justify-content:space-between;font-size:11px;color:#8fa6cb;margin-top:6px;">
      <span id="waveFluxText">CURRENT FLUX: 0 KB/s · SAMPLING: 3000ms</span>
      <span id="waveEdgeNodes">MODE: LOCAL (STANDALONE)</span>
    </div>
  </div>
  <div class="panel">
    <h2>⚡ 客户端配置导出中心 (Client Profile Export)</h2>
    <div class="btn-row">
      <button id="btnCopySub">复制统一配置地址 (/api/v1/profile/&lt;UUID&gt;)</button>
      <button id="btnLoadSub">预览当前配置内容</button>
    </div>
    <pre id="rawBox">唯一配置地址：基于客户端 User-Agent 自动分发 Base64 或 YAML 配置</pre>
  </div>
  <div class="panel">
    <h2>🛡 近期自愈与监控告警 (Recent Alerts)</h2>
    <table>
      <thead><tr><th>时间</th><th>级别</th><th>模块</th><th>详情</th></tr></thead>
      <tbody id="alertBody"><tr><td colspan="4">暂无异常告警</td></tr></tbody>
    </table>
  </div>
</div>
<script${nonceAttr}>
(() => {
  const uid = ${JSON.stringify(safeId)};
  const base = location.origin + '/api/v1/profile/' + uid;
  const rawBox = document.getElementById('rawBox');
  rawBox.textContent = '唯一配置入口: ' + base;
  document.getElementById('btnCopySub').onclick = async () => {
    await navigator.clipboard.writeText(base);
    rawBox.textContent = '已复制唯一配置 URL: ' + base;
  };
  document.getElementById('btnLoadSub').onclick = async () => {
    const r = await fetch(base + '?export=1');
    const txt = (await r.text()).trim();
    try {
      rawBox.textContent = atob(txt).trim();
    } catch {
      rawBox.textContent = txt;
    }
  };
  function fmtB(n){const u=['B','KB','MB','GB','TB'];let i=0;while(n>=1024&&i<4){n/=1024;i++;}return n.toFixed(i?1:0)+u[i];}
  const cvs = document.getElementById('waveCanvas');
  const cx = cvs.getContext('2d');
  const fluxHistory = Array.from({ length: 46 }, () => 0);
  let lastTot = 0;
  function drawWave(bps) {
    fluxHistory.push(bps);
    if (fluxHistory.length > 46) fluxHistory.shift();
    cx.clearRect(0, 0, cvs.width, cvs.height);
    cx.strokeStyle = 'rgba(0, 245, 212, 0.08)';
    cx.lineWidth = 1;
    for (let x = 0; x < cvs.width; x += 40) { cx.beginPath(); cx.moveTo(x, 0); cx.lineTo(x, cvs.height); cx.stroke(); }
    for (let y = 0; y < cvs.height; y += 20) { cx.beginPath(); cx.moveTo(0, y); cx.lineTo(cvs.width, y); cx.stroke(); }
    const maxVal = Math.max(1024, ...fluxHistory);
    cx.beginPath();
    cx.strokeStyle = '#00f5d4';
    cx.lineWidth = 2;
    cx.shadowColor = 'rgba(0, 245, 212, 0.6)';
    cx.shadowBlur = 6;
    const step = cvs.width / (fluxHistory.length - 1);
    fluxHistory.forEach((v, i) => {
      const h = cvs.height - 10 - (v / maxVal) * (cvs.height - 20);
      if (i === 0) cx.moveTo(0, h); else cx.lineTo(i * step, h);
    });
    cx.stroke();
    cx.shadowBlur = 0;
  }
  async function tick(){
    try {
      const r = await fetch('/api/v1/metrics/' + uid + '?detail=1', { cache: 'no-store' });
      const d = await r.json();
      const tot = (d.bytesUp || 0) + (d.bytesDown || 0);
      const inst = lastTot > 0 ? Math.max(0, (tot - lastTot) / 3) : 0;
      lastTot = tot;
      drawWave(inst);
      document.getElementById('waveFluxText').textContent = 'CURRENT FLUX: ' + fmtB(inst) + '/s · SAMPLING: 3000ms · OSCILLOSCOPE ACTIVE';
      const edgeLabel = d.edge
        ? (d.edge.ready ? 'EDGE MESH: ACTIVE (HA x' + (d.edge.haConnections || 1) + ')' : 'EDGE MESH: SYNCING...')
        : 'MODE: LOCAL (STANDALONE)';
      document.getElementById('waveEdgeNodes').textContent = edgeLabel;
      document.getElementById('statusBadge').textContent = d.draining ? 'DRAINING' : 'ONLINE';
      document.getElementById('vSelf').textContent = d.selfCheck && d.selfCheck.ok ? 'HEALTHY' : 'WARN';
      document.getElementById('vEdge').textContent = d.edge ? (d.edge.ready ? 'READY (' + d.edge.protocol + ' · ' + (d.edge.haConnections || 1) + 'x)' : 'SYNCING') : 'LOCAL';
      document.getElementById('vChan').textContent = d.activeChannels + ' / ' + d.totalChannels;
      document.getElementById('vTraffic').textContent = fmtB(d.bytesUp) + ' / ' + fmtB(d.bytesDown);
      document.getElementById('vSys').textContent = d.uptimeSec + 's / ' + d.rssMB + 'MB';
      const tb = document.getElementById('alertBody');
      if (d.recentAlerts && d.recentAlerts.length) {
        const rows = d.recentAlerts.slice().reverse().map((a) => {
          const tr = document.createElement('tr');
          for (const val of [String(a.ts || '').slice(11, 19), String(a.level || ''), String(a.component || ''), String(a.message || '')]) {
            const td = document.createElement('td');
            td.textContent = val;
            tr.appendChild(td);
          }
          return tr;
        });
        tb.replaceChildren(...rows);
      }
    } catch {}
  }
  tick();
  setInterval(tick, 3000);
})();
</script>
</body>
</html>`;
}

if (CFG.statsIntervalMs > 0) {
  registerInterval(() => {
    const x = snapshot();
    log('debug', `stats: active=${x.activeChannels} sessions=${x.sessions} total=${x.totalChannels} up=${fmtBytes(x.bytesUp)} down=${fmtBytes(x.bytesDown)} rss=${x.rssMB}MB`);
  }, CFG.statsIntervalMs);
}

module.exports = { snapshot, prometheusMetrics, renderAdminHtml };
