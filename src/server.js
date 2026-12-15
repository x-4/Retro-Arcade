'use strict';
// 街机实时网络接入层：单端口 HTTP/1.1 + h2c 首包嗅探、连接窗口调优与 H2 心跳保活

const http = require('http');
const http2 = require('http2');
const net = require('net');
const { CFG } = require('./config');
const { log } = require('./log');
const { handler } = require('./router');

const H2_SETTINGS = { maxConcurrentStreams: 1024, initialWindowSize: 8 * 1024 * 1024, maxHeaderListSize: 65536 };
const H2_PREFACE_HEAD = 'PRI ';

function tuneH2(server) {
  server.on('session', (s) => {
    try { s.setLocalWindowSize(32 * 1024 * 1024); } catch {}
    s.on('error', (e) => log('debug', 'h2 session error:', e.message));
    // 周期性 HTTP/2 PING 保活 + 10s 超时熔断：防止移动网络切换静默黑洞导致僵尸会话长期滞留
    let pingPending = false;
    const pingIv = setInterval(() => {
      if (s.closed || s.destroyed) { clearInterval(pingIv); return; }
      if (pingPending) return;
      pingPending = true;
      const ackTimer = setTimeout(() => {
        pingPending = false;
        clearInterval(pingIv);
        if (!s.destroyed) { try { s.destroy(); } catch {} }
      }, 10000);
      ackTimer.unref();
      try {
        s.ping((err) => {
          pingPending = false;
          clearTimeout(ackTimer);
          if (err && !s.destroyed) {
            clearInterval(pingIv);
            try { s.destroy(); } catch {}
          }
        });
      } catch {
        pingPending = false;
        clearTimeout(ackTimer);
        clearInterval(pingIv);
      }
    }, 25000);
    pingIv.unref();
    s.once('close', () => clearInterval(pingIv));
  });
  server.on('sessionError', (e) => log('debug', 'h2 sessionError:', e.message));
}

function createServer() {
  const h1 = http.createServer({ maxHeaderSize: 65536, noDelay: true }, handler);
  h1.requestTimeout = 0;
  // 上游 Keep-Alive (100s) 显式高于边缘连接器默认空闲池超时 (90s)，消除连接复用关闭竞态引发的偶发 502；首包慢连接防挂死由下方 sock.setTimeout(15000) 接管
  h1.keepAliveTimeout = 100000;
  h1.headersTimeout = 105000;
  h1.timeout = 0;
  h1.on('clientError', (e, sock) => { if (sock.writable) sock.destroy(); });
  const h2 = http2.createServer({
    settings: H2_SETTINGS,
    maxSessionMemory: CFG.h2MaxSessionMemory || 256,
    maxSessionRejectedStreams: 32,
    maxSessionInvalidFrames: 64,
  }, handler);
  tuneH2(h2);

  const route = (sock) => {
    sock.on('error', () => {});
    try { sock.setNoDelay(true); sock.setKeepAlive(true, 30000); } catch {}
    // 对端已发 FIN（CLOSE_WAIT）后若 10 秒仍未关闭则强制回收，杜绝句柄泄漏
    sock.on('end', () => {
      const t = setTimeout(() => { if (!sock.destroyed) sock.destroy(); }, 10000);
      t.unref();
      sock.once('close', () => clearTimeout(t));
    });
    sock.setTimeout(15000, () => sock.destroy());
    let headBuf = null;
    const sniff = () => {
      const chunk = sock.read();
      if (!chunk) {
        if (sock.readableEnded) sock.destroy();
        return;
      }
      const combined = headBuf ? Buffer.concat([headBuf, chunk]) : chunk;
      if (combined.length < 4 && H2_PREFACE_HEAD.startsWith(combined.toString('latin1'))) {
        headBuf = combined;
        sock.once('readable', sniff);
        return;
      }
      sock.setTimeout(0);
      sock.unshift(combined);
      const isH2 = combined.length >= 4 && combined.toString('latin1', 0, 4) === H2_PREFACE_HEAD;
      (isH2 ? h2 : h1).emit('connection', sock);
    };
    sock.once('readable', sniff);
  };

  return net.createServer({ allowHalfOpen: false }, route);
}

module.exports = { createServer, H2_SETTINGS };
