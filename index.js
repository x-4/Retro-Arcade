#!/usr/bin/env node
'use strict';
/**
 * NEON PIXEL — Retro Arcade Web Game & Realtime Sync Engine (Node.js >= 18, 零外部依赖)
 *
 * 环境变量：
 *   PORT          全局监听端口（默认 8080）
 *   LISTEN        监听绑定地址（默认双栈 ::，Compose 映射默认 0.0.0.0）
 *   UUID          接口与会话令牌 UUID（不设则首次启动自动生成并持久化到 uuid 文件）
 *   TOKEN         边缘状态同步扩展令牌（可选）
 *   LOG           日志输出级别（error | info | debug，默认 info）
 */

const [major] = process.versions.node.split('.').map(Number);
if (major < 18) { console.error(`需要 Node.js >= 18，当前 ${process.version}`); process.exit(1); }

// 极速 CLI 短路路径：--help 与容器高频 --healthcheck 零业务模块加载、零额外线程开销
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log(`NEON PIXEL Retro Arcade Server
用法: [环境变量...] node index.js [--check] [--healthcheck] [--help]
环境变量：
  PORT            全局监听端口（默认 8080）
  LISTEN          监听绑定地址（可选，如 127.0.0.1 或 0.0.0.0）
  UUID            接口与会话令牌 UUID（不设则首次启动自动生成并持久化到 uuid 文件）
  TOKEN           边缘同步扩展令牌（可选）
  LOG             日志输出级别（error | info | debug，默认 info）
CLI 选项：
  --check         只检查配置是否有效，不启动服务
  --healthcheck   探测本地正在运行的服务 (/healthz)，用于容器 HEALTHCHECK`);
  process.exit(0);
}

if (process.argv.includes('--healthcheck')) {
  const http = require('http');
  const fs = require('fs');
  const path = require('path');
  let dotEnvText = null;
  const readDotEnvKey = (key) => {
    if (dotEnvText === null) {
      try { dotEnvText = fs.readFileSync(path.join(__dirname, '.env'), 'utf8'); } catch { dotEnvText = ''; }
    }
    if (!dotEnvText) return '';
    const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^#\\r\\n]*))`, 'm');
    const m = re.exec(dotEnvText);
    return m ? String(m[1] ?? m[2] ?? m[3] ?? '').trim() : '';
  };
  const resolveOpt = (flag, envKey) => {
    const fi = process.argv.indexOf(flag);
    let val = (fi > 0 ? process.argv[fi + 1] : undefined) || process.env[envKey] || '';
    if (!val && process.env[envKey + '_FILE']) {
      try { val = fs.readFileSync(process.env[envKey + '_FILE'], 'utf8').trim(); } catch {}
    }
    if (!val) val = readDotEnvKey(envKey);
    return String(val || '').trim();
  };
  const port = parseInt(resolveOpt('--port', 'PORT') || '8080', 10) || 8080;
  const rawListen = resolveOpt('--listen', 'LISTEN');
  const host = (!rawListen || rawListen === '0.0.0.0' || rawListen === '::') ? '127.0.0.1' : rawListen;
  const req = http.get({ host, port, path: '/healthz', timeout: 4000 }, (res) => {
    res.resume();
    process.exit(res.statusCode === 200 ? 0 : 1);
  });
  req.on('timeout', () => { req.destroy(); process.exit(1); });
  req.on('error', () => process.exit(1));
} else {
  // 按真实容器可用内存自适应配置 libuv 线程池（PaaS 小内存收敛至 6，高配 VPS 扩充至 16）
  if (!process.env.UV_THREADPOOL_SIZE) {
    const os = require('os');
    const constrained = typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : 0;
    const total = os.totalmem();
    const availMB = Math.floor(((constrained > 0 && constrained < total) ? constrained : total) / 1048576);
    process.env.UV_THREADPOOL_SIZE = availMB <= 512 ? '6' : '16';
  }
  const { main } = require('./src/main');
  main();
}
