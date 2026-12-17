'use strict';
// 路由与状态同步网关：静态资源服务、街机遥测 API、分包上行 (packet-up) / 流式同步 (stream-up / stream-one)

const net = require('net');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { CFG, BASE, USERS, INSTANCE_TAG, EDGE, stageToken, deriveConservativeUriExtra } = require('./config');
const { log } = require('./log');
const { stats, registerInterval, checkMemoryOverload } = require('./stats');
const { isBanned, noteAuthFail, safeEq, maskIp } = require('./security');
const { isPrivateIP, isTrustedEdgeRelayIp, normalizeIp } = require('./netutil');
const { Channel, registry, findUser, STAGE_REV } = require('./channel');
const { closedSessions, rejectedSessions, rejectSession, sessions, upsertSession } = require('./session');
const { snapshot, prometheusMetrics, renderAdminHtml } = require('./monitor');
const { getPulseBuffer, recordScore, recordTelemetry, listReplays, getReplay, recordReplay, startRadioStream, loadBoard, RADIO_FILENAME } = require('./arcade');

// ───────────────────────────── 静态站点（复古街机前端，带异步内存缓存 + ETag + Gzip） ─────────────────────────────

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.css', '.js', '.json', '.svg', '.txt']);
const staticCache = new Map();
const POLY_META_NAMES = ['revision', 'release', 'version', 'asset-id'];
const POLY_META_NAME = POLY_META_NAMES[(parseInt(INSTANCE_TAG.slice(0, 2), 16) || 0) % POLY_META_NAMES.length];

async function getStaticEntry(full, ext) {
  const st = await fs.promises.stat(full);
  if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
  const cached = staticCache.get(full);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached;
  let raw = await fs.promises.readFile(full);
  // 实例级多态页面与静态资源签名：采用通用标准元数据键名注入随机盐标识，实现“一实例一 ETag”且无固定私有标签特征
  if (ext === '.html') {
    const htmlStr = raw.toString('utf8').replace('</head>', `  <meta name="${POLY_META_NAME}" content="${INSTANCE_TAG}">\n</head>`);
    raw = Buffer.from(htmlStr, 'utf8');
  } else if (ext === '.js' || ext === '.css') {
    raw = Buffer.concat([raw, Buffer.from(`\n/* @rev ${INSTANCE_TAG} */\n`, 'utf8')]);
  }
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
  const etag = `"${hash}"`;
  const gz = COMPRESSIBLE.has(ext) && raw.length >= 256 ? zlib.gzipSync(raw, { level: 6 }) : null;
  const entry = { mtimeMs: st.mtimeMs, size: st.size, raw, gz, etag, ext };
  if (staticCache.size > 128) staticCache.delete(staticCache.keys().next().value);
  staticCache.set(full, entry);
  return entry;
}

function applyBrowserSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (!CFG.webDir) return false;
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return false; }
  if (rel === '/') rel = '/index.html';
  const root = path.resolve(CFG.webDir);
  const full = path.resolve(root, '.' + rel);
  if (full !== root && !full.startsWith(root + path.sep)) return false;
  try {
    const ext = path.extname(full).toLowerCase();
    const entry = await getStaticEntry(full, ext);
    if (!entry) return false;
    res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', (ext === '.html' || rel === '/sw.js') ? 'no-cache' : 'public, max-age=3600');
    if (rel === '/sw.js') res.setHeader('Service-Worker-Allowed', '/');
    res.setHeader('ETag', entry.etag);
    applyBrowserSecurityHeaders(res);
    if (ext === '.html') {
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    }
    if (req.headers['if-none-match'] === entry.etag) {
      res.statusCode = 304;
      res.end();
      return true;
    }
    const acceptGz = entry.gz && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    const body = acceptGz ? entry.gz : entry.raw;
    if (acceptGz) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
    }
    res.setHeader('Content-Length', body.length);
    res.statusCode = 200;
    if (req.method === 'HEAD') { res.end(); return true; }
    res.end(body);
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────────── HTTP 帧与会话提取 ─────────────────────────────

const SESSION_KEYS = stageToken('sessKeys').split(',');
const SEQ_KEYS = stageToken('seqKeys').split(',');
const DATA_KEYS = stageToken('dataKeys').split(',');
const PAD_HEADER = stageToken('padHeader');
const CF_IP_HEADER = stageToken('cfIpHeader');
const CF_RAY_HEADER = stageToken('cfRayHeader');
const CLIENT_UA_RE = new RegExp(stageToken('clientUaPattern'), 'i');
const SID_RE = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,64}|(?=.*\d)[A-Za-z0-9_-]{16,64})$/i;
const PREVIEW_BOT_UA_RE = /TelegramBot|Discordbot|Slackbot|WhatsApp|Twitterbot|facebookexternalhit|LinkedInBot|Applebot|Googlebot|bingbot|YandexBot|Baiduspider|HeadlessChrome|PhantomJS|UrlScan|censys|shodan|fofa|zoomeye|binaryedge|leakix|expanse|netsystemsresearch|zgrab|masscan|nmap|nuclei|httpx|curl\/|wget\/|python-requests|python-urllib|go-http-client|libwww-perl|scrapy/i;
const ACTIVE_SCANNER_UA_RE = /HeadlessChrome|PhantomJS|UrlScan|censys|shodan|fofa|zoomeye|binaryedge|leakix|expanse|netsystemsresearch|zgrab|masscan|nmap|nuclei|httpx|curl\/|wget\/|python-requests|python-urllib|libwww-perl|scrapy/i;

const CLIENT_PAD_TOKEN_RE = /(?:^|[?&;\s])x_padding=X{32,2048}(?:$|[&#;\s])/;
const CLIENT_PAD_HDR_RE = /^X{32,2048}$/;

function hasClientPadding(req) {
  const hdrs = req && req.headers ? req.headers : {};
  const directPad = hdrs[PAD_HEADER.toLowerCase()];
  if (directPad && CLIENT_PAD_HDR_RE.test(String(directPad).trim())) return true;
  const ref = String(hdrs.referer || '');
  if (ref && CLIENT_PAD_TOKEN_RE.test(ref)) return true;
  const ck = String(hdrs.cookie || '');
  if (ck && CLIENT_PAD_TOKEN_RE.test(ck)) return true;
  const url = String((req && req.url) || '');
  const qi = url.indexOf('?');
  return qi >= 0 && CLIENT_PAD_TOKEN_RE.test(url.slice(qi));
}

function parseCookies(h) {
  const out = {};
  if (!h) return out;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// 提取会话标识与帧序号，支持 path / query / header / cookie 四种位置（兼容 /api/v1/telemetry/<sid>/<seq> 复用路径）
function extractMeta(req, rest, query) {
  const sub = rest.split('/');
  let p = sub[0] === 'telemetry' ? 1 : 0;
  let session = '', seq = '';
  const qs = new URLSearchParams(query);
  const cookies = parseCookies(req.headers.cookie);

  for (const k of SESSION_KEYS) {
    session = qs.get(k) || req.headers[k.toLowerCase()] || cookies[k] || '';
    if (session) break;
  }
  if (!session && sub.length > p && sub[p]) { session = sub[p]; p++; }
  else if (session && sub[0] === '' && sub.length === 1) { /* 会话在 query/header/cookie */ }

  for (const k of SEQ_KEYS) {
    seq = qs.get(k) || req.headers[k.toLowerCase()] || cookies[k] || '';
    if (seq) break;
  }
  if (!seq && sub.length > p && sub[p]) { seq = sub[p]; p++; }
  return { session, seq };
}

function extractHeaderPayload(req) {
  const cookies = parseCookies(req.headers.cookie);
  for (const key of DATA_KEYS) {
    const chunks = [];
    let totalChars = 0;
    for (let i = 0; i < 64 && req.headers[`${key.toLowerCase()}-${i}`]; i++) {
      const part = String(req.headers[`${key.toLowerCase()}-${i}`]);
      totalChars += part.length;
      if (totalChars > 87384) throw Object.assign(new Error('header payload too large'), { status: 413 });
      chunks.push(part);
    }
    if (chunks.length) return Buffer.from(chunks.join(''), 'base64url');
    for (let i = 0; i < 64 && cookies[`${key}_${i}`]; i++) {
      const part = String(cookies[`${key}_${i}`]);
      totalChars += part.length;
      if (totalChars > 87384) throw Object.assign(new Error('cookie payload too large'), { status: 413 });
      chunks.push(part);
    }
    if (chunks.length) return Buffer.from(chunks.join(''), 'base64url');
  }
  return null;
}

// 自适应微批写聚合器（Micro-Batch Downlink Coalescing）：
// 大块数据（>=32KB）直接零拷贝直写；同事件循环微任务内的高频小包自动聚合并通过 cork/uncork 合并写出，0ms 额外定时器延迟
function makeDown(res) {
  let q = [];
  let qBytes = 0;
  let scheduled = false;
  let backpressured = false;
  let closed = false;
  let drainWaiters = [];

  const wakeDrain = () => {
    backpressured = false;
    if (drainWaiters.length > 0) {
      const list = drainWaiters;
      drainWaiters = [];
      for (const fn of list) { try { fn(); } catch {} }
    }
  };
  if (typeof res.on === 'function') {
    res.on('drain', wakeDrain);
    res.once('close', wakeDrain);
  }

  const hardDestroy = () => {
    try {
      if (res.stream) {
        const st = res.stream;
        // 僵死流（closed=true 但 destroyed=false）上 close() 是空操作，必须 destroy() 才能真正释放
        if (!st.destroyed) { st.destroy(); }
      }
      else if (res.socket) res.socket.destroy();
      else if (typeof res.destroy === 'function') res.destroy();
    } catch {}
  };

  const flush = () => {
    scheduled = false;
    if (closed || !q.length || res.destroyed || res.writableEnded) {
      q = [];
      qBytes = 0;
      return;
    }
    const payload = q.length === 1 ? q[0] : Buffer.concat(q, qBytes);
    q = [];
    qBytes = 0;
    try {
      backpressured = !res.write(payload);
    } catch {
      backpressured = false;
    }
  };

  return {
    write(b, immediate = false) {
      if (closed || res.destroyed || res.writableEnded) return false;
      if (!b || !b.length) return !backpressured;
      if (immediate) {
        if (q.length) flush();
        try {
          backpressured = !res.write(b);
          return !backpressured;
        } catch {
          return true;
        }
      }
      if (q.length === 0 && b.length >= 32768) {
        try {
          backpressured = !res.write(b);
          return !backpressured;
        } catch {
          return true;
        }
      }
      q.push(b);
      qBytes += b.length;
      if (qBytes >= 32768) {
        flush();
      } else if (!scheduled) {
        scheduled = true;
        queueMicrotask(flush);
      }
      return !backpressured && qBytes < 65536;
    },
    drain(fn) {
      if (closed || !backpressured || res.destroyed || res.writableEnded || res.writableNeedDrain === false) {
        backpressured = false;
        queueMicrotask(fn);
        return;
      }
      drainWaiters.push(fn);
    },
    end() {
      if (closed) return;
      try {
        if (q.length) flush();
      } catch {}
      closed = true;
      wakeDrain();
      try {
        if (!res.writableEnded && !res.destroyed) res.end();
      } catch {}
    },
    destroy() {
      q = [];
      qBytes = 0;
      closed = true;
      wakeDrain();
      if (res.headersSent && !res.writableEnded && !res.destroyed) {
        const transportOpen = res.stream
          ? (!res.stream.closed && !res.stream.destroyed)
          : (res.socket ? (!res.socket.destroyed && res.socket.writable) : true);
        if (transportOpen) {
          const timer = setTimeout(hardDestroy, 2000);
          timer.unref();
          if (typeof res.once === 'function') {
            res.once('finish', () => clearTimeout(timer));
            res.once('close', () => clearTimeout(timer));
          }
          try {
            res.end();
          } catch {
            clearTimeout(timer);
            hardDestroy();
          }
          return;
        }
      }
      hardDestroy();
    },
  };
}

async function readBody(req, limit, timeoutMs = CFG.bodyTimeoutMs || 30000) {
  const chunks = [];
  let n = 0;
  const it = req[Symbol.asyncIterator]();
  for (;;) {
    let timer = null;
    const step = await Promise.race([
      it.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('body read timeout'), { status: 408 }));
        }, timeoutMs);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!step || step.done) break;
    const c = step.value;
    if (c && c.length) {
      n += c.length;
      if (n > limit) throw Object.assign(new Error('too large'), { status: 413 });
      chunks.push(c);
    }
  }
  return chunks.length === 0 ? Buffer.alloc(0) : (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, n));
}

// 丢弃请求体的剩余数据。h2 兼容层在 req 背压时会暂停底层 stream；而 for-await 提前退出会销毁 req，
// 之后 req.resume() 不再生效，底层 stream 永远没人恢复 → 流/会话/TCP 连接一起滞留。所以必须直接恢复底层 stream。
function drain(req) {
  try { req.resume(); } catch {}
  try { if (req.stream && !req.stream.destroyed) req.stream.resume(); } catch {}
}

// 注意：不要对仍在上传的 h2 流调用 close(NGHTTP2_CANCEL)——Node 22 的 http2 在此情形下会进入原生发送死循环，
// 内存数秒内涨到数 GB 并 std::bad_alloc 崩溃；统一用 stream.destroy()。
function killStream(req) {
  drain(req);
  const st = req.stream;
  try {
    if (st) { if (!st.destroyed) { st.destroy(); } }
    else if (req.socket) req.socket.destroy(); // h1：请求体没读完的连接不能复用，直接断开
  } catch {}
}

// "客户端已离开"的统一信号。
function onGone(req, res, fn) {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    killStream(req);
    fn();
  };
  res.on('close', once);
  req.on('aborted', once);
  if (req.stream) req.stream.on('aborted', once);
}

function respond(res, code, body) {
  if (res.headersSent) return;
  res.statusCode = code;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (body) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(body);
  } else {
    if (code !== 204 && code !== 304 && typeof res.hasHeader === 'function' && !res.hasHeader('content-length')) {
      res.setHeader('Content-Length', '0');
    }
    res.end();
  }
}

function respondJson(res, code, obj) {
  if (res.headersSent) return;
  res.statusCode = code;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(obj));
}

function sendProfileHeaders(res, contentType) {
  const totalAllowance = 1024 * 1024 * 1024 * 1024;
  const expireTs = Math.floor(Date.now() / 1000) + 365 * 86400;
  const userinfo = `upload=${stats.up}; download=${stats.down}; total=${totalAllowance}; expire=${expireTs}`;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('profile-update-interval', '24');
  res.setHeader('subscription-userinfo', userinfo);
  res.setHeader('Content-Type', contentType);
}

function matchUserPath(pathname, prefix) {
  let matched = null;
  for (const u of USERS) {
    if (safeEq(pathname, prefix + u.text)) matched = u;
  }
  return matched;
}

async function readStreamPrefix(it, minBytes, timeoutMs) {
  const chunks = [];
  let len = 0;
  let timer = null;
  const timeoutP = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    timer.unref();
  });
  try {
    while (len < minBytes) {
      const step = await Promise.race([it.next(), timeoutP]);
      if (step && step.timedOut) return { buf: Buffer.concat(chunks, len), timedOut: true, done: false };
      if (!step || step.done) return { buf: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, len), timedOut: false, done: true };
      if (step.value && step.value.length) {
        chunks.push(step.value);
        len += step.value.length;
      }
    }
    return { buf: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, len), timedOut: false, done: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readRestFromIterator(it, prefixBuf, limit, timeoutMs = CFG.bodyTimeoutMs || 30000) {
  const chunks = prefixBuf && prefixBuf.length ? [prefixBuf] : [];
  let n = prefixBuf ? prefixBuf.length : 0;
  if (n > limit) throw Object.assign(new Error('too large'), { status: 413 });
  for (;;) {
    let timer = null;
    const step = await Promise.race([
      it.next(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error('body read timeout'), { status: 408 }));
        }, timeoutMs);
        timer.unref();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (!step || step.done) break;
    const c = step.value;
    if (c && c.length) {
      n += c.length;
      if (n > limit) throw Object.assign(new Error('too large'), { status: 413 });
      chunks.push(c);
    }
  }
  return chunks.length === 0 ? Buffer.alloc(0) : (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, n));
}

let paddingRing = crypto.randomBytes(1536).toString('base64url');
registerInterval(() => { paddingRing = crypto.randomBytes(1536).toString('base64url'); }, 300000);
function paddingValue() {
  const len = 100 + Math.floor(Math.random() * 412);
  const off = Math.floor(Math.random() * Math.max(1, paddingRing.length - len));
  return paddingRing.slice(off, off + len);
}

const CF_RAY_RE = /^[0-9a-f]{16}-[a-z]{3}$/i;

function isLocalUpstream(req) {
  const direct = String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  return isPrivateIP(direct);
}

function clientIp(req) {
  const direct = normalizeIp((req.socket && req.socket.remoteAddress) || '');
  if (isPrivateIP(direct)) {
    const cf = normalizeIp(req.headers[CF_IP_HEADER] || '');
    const cfRay = String(req.headers[CF_RAY_HEADER] || '').trim();
    const xff = String(req.headers['x-forwarded-for'] || '');
    const parts = xff ? xff.split(',').map((p) => normalizeIp(p)).filter(Boolean) : [];
    const pubParts = parts.filter((p) => !isPrivateIP(p));
    const isLoopback = direct === '127.0.0.1' || direct === '::1';
    const lastPubHop = pubParts.length > 0 ? pubParts[pubParts.length - 1] : '';
    // 仅当本地启用跨区边缘同步守护且来自回环链路，或携带合法 CF-Ray 且最右公网跳点属于官方 Anycast 边缘网段时才采信 CF-Connecting-IP，
    // 彻底封堵自建 Web 网关或非边缘 PaaS 下伪造 CF-Connecting-IP 绕过封禁及恶意封锁正常用户 IP
    const trustEdgeHeader = (EDGE.enabled && isLoopback && (pubParts.length === 0 || pubParts.includes(cf) || isTrustedEdgeRelayIp(lastPubHop))) ||
      (CF_RAY_RE.test(cfRay) && lastPubHop && isTrustedEdgeRelayIp(lastPubHop) && pubParts.includes(cf));
    if (trustEdgeHeader && cf) return cf;
    if (pubParts.length > 0) return lastPubHop;
    if (parts.length > 0) return parts[parts.length - 1];
    const real = normalizeIp(req.headers['x-real-ip'] || '');
    if (real) return real;
  }
  return direct;
}

// 限制单个公网 IP 同时挂起的未鉴权会话数（鉴权通过即释放槽位，超限仅做 429 流控、绝不误封正常突发 IP）
const unauthGetByIp = new Map();
const MAX_UNAUTH_GET_PER_IP = 64;

// 全局共享的街机 SSE 广播池（O(1) 单定时器驱动所有在线观战/游戏客户端，上限 256 个连接 + 慢客户端背压熔断）
const sseClients = new Set();
const MAX_SSE_CLIENTS = 256;
registerInterval(() => {
  if (sseClients.size === 0) return;
  const frame = Buffer.concat([Buffer.from('data: '), getPulseBuffer(), Buffer.from('\n\n')]);
  for (const res of sseClients) {
    if (res.destroyed || res.writableEnded || res.writableLength > 65536) {
      sseClients.delete(res);
      if (!res.destroyed && !res.writableEnded) { try { res.destroy(); } catch {} }
      continue;
    }
    stats.arcadeDown += frame.length;
    try { res.write(frame); } catch { sseClients.delete(res); }
  }
}, 3000);

// 街机游戏实时状态流、遥测帧上报与排行榜 API（与底层数据流同构，共享 /api/v1/* 及 <BASE>/* 路由特征）
async function handleArcadeApi(req, res, pathname, query) {
  const rest = pathname.startsWith(BASE) ? pathname.slice(BASE.length) : null;

  // 1) 实时能量脉冲 SSE 事件流（GET /api/v1/events 或 <BASE>events）
  const isEvents = pathname === '/api/v1/events' || pathname === '/api/arcade/events' || rest === 'events';
  if (isEvents && req.method === 'GET') {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      const oldest = sseClients.values().next().value;
      if (oldest) { sseClients.delete(oldest); try { oldest.end(); } catch {} }
    }
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/event-stream');
    res.statusCode = 200;
    res.flushHeaders();
    const firstFrame = Buffer.concat([Buffer.from('data: '), getPulseBuffer(), Buffer.from('\n\n')]);
    stats.arcadeDown += firstFrame.length;
    try { res.write(firstFrame); } catch {}
    sseClients.add(res);
    onGone(req, res, () => sseClients.delete(res));
    return true;
  }

  // 2) 游戏状态快照查询（GET /api/v1/state）
  const isState = pathname === '/api/v1/state' || pathname === '/api/v1/leaderboard' || pathname === '/api/arcade/state' ||
    rest === 'state' || rest === 'leaderboard' || (rest === '' && req.method === 'GET' && /(^|&)mode=state(&|$)/.test(query));
  if (isState && (req.method === 'GET' || req.method === 'HEAD')) {
    const buf = getPulseBuffer();
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Length', buf.length);
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }

  // 3) 玩家实时操作帧遥测上报（POST /api/v1/telemetry[/<sid>/<seq>]）：首包 17 字节分流，JSON 遥测严格限 4KB，二进制流移交下方预鉴权而绝不提前缓冲 16MB
  const isTelemetry = (
    pathname === '/api/v1/telemetry' || pathname.startsWith('/api/v1/telemetry/') ||
    rest === 'telemetry' || (rest && rest.startsWith('telemetry/'))
  ) && req.method === 'POST';
  if (isTelemetry) {
    const meta = extractMeta(req, rest !== null ? rest : pathname.replace(/^\/api\/v1\//, ''), query);
    if (!meta.session || !sessions.has(meta.session)) {
      const it = req[Symbol.asyncIterator]();
      const head = await readStreamPrefix(it, 17, 3000);
      if (head.buf.length === 0 || head.buf[0] === 0x7b) {
        if (Number(req.headers['content-length'] || 0) > 4096) {
          if (!head.done) res.once('finish', () => killStream(req));
          drain(req);
          respond(res, 413);
          return true;
        }
        const raw = head.done ? head.buf : await readRestFromIterator(it, head.buf, 4096);
        res.setHeader('Access-Control-Allow-Origin', '*');
        recordTelemetry(raw, clientIp(req));
        res.setHeader('Cache-Control', 'no-store');
        respond(res, 200);
        return true;
      }
      req._preReadStream = { it, head };
    }
  }

  // 4) 排行榜高分提交（POST /api/v1/score）
  const isScore = (pathname === '/api/v1/score' || pathname === '/api/arcade/score' || rest === 'score') && req.method === 'POST';
  if (isScore) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const raw = await readBody(req, 4096);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { respond(res, 400); return true; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { respond(res, 400); return true; }
    const out = recordScore(body.game, body.name, body.score, clientIp(req));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = out.ok ? 200 : (out.status || 400);
    res.end(JSON.stringify(out));
    return true;
  }

  // 5) 全服幽灵回放轨迹列表与详情（GET /api/v1/replays, GET /api/v1/replays/<id>）
  const isReplaysGet = (pathname === '/api/v1/replays' || pathname.startsWith('/api/v1/replays/') ||
    rest === 'replays' || (rest && rest.startsWith('replays/'))) && (req.method === 'GET' || req.method === 'HEAD');
  if (isReplaysGet) {
    const subPath = pathname.startsWith('/api/v1/replays/') ? pathname.slice('/api/v1/replays/'.length) :
      (rest && rest.startsWith('replays/') ? rest.slice('replays/'.length) : '');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (subPath) {
      const rep = getReplay(subPath);
      if (!rep) { respondJson(res, 404, { ok: false, error: 'not found' }); return true; }
      const buf = Buffer.from(JSON.stringify({ ok: true, replay: rep }));
      res.setHeader('Content-Length', buf.length);
      res.end(req.method === 'HEAD' ? undefined : buf);
      return true;
    }
    const qGame = (query.match(/(?:^|&)game=([^&]+)/) || [])[1] || '';
    const list = listReplays(qGame ? decodeURIComponent(qGame) : undefined);
    const buf = Buffer.from(JSON.stringify({ ok: true, replays: list }));
    res.setHeader('Content-Length', buf.length);
    res.end(req.method === 'HEAD' ? undefined : buf);
    return true;
  }

  // 6) 幽灵操作轨迹与战绩提交（POST /api/v1/replays）
  const isReplaysPost = (pathname === '/api/v1/replays' || rest === 'replays') && req.method === 'POST';
  if (isReplaysPost) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const raw = await readBody(req, 65536);
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { respond(res, 400); return true; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) { respond(res, 400); return true; }
    const out = recordReplay(body, clientIp(req));
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = out.ok ? 200 : (out.status || 400);
    res.end(JSON.stringify(out));
    return true;
  }

  // 7) 实时街机在线电台流（GET /api/v1/radio/stream）
  const isRadio = (pathname === '/api/v1/radio/stream' || pathname === '/api/arcade/radio' || rest === 'radio/stream') && (req.method === 'GET' || req.method === 'HEAD');
  if (isRadio) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Disposition', `inline; filename="${RADIO_FILENAME}"`);
      res.setHeader('Accept-Ranges', 'none');
      res.end();
      return true;
    }
    startRadioStream(res);
    return true;
  }
  return false;
}


function handler(req, res) {
  req.on('error', () => {});
  res.on('error', () => {});
  handleRequest(req, res).catch((e) => {
    log('debug', 'handler error', e && e.message);
    if (!res.headersSent) {
      if (!req.complete && (!req.httpVersionMajor || req.httpVersionMajor < 2)) {
        res.setHeader('Connection', 'close');
      }
      res.once('finish', () => killStream(req));
      drain(req);
      respond(res, e && e.status ? e.status : 500);
    } else {
      killStream(req);
      if (res.stream) { if (!res.stream.destroyed) res.stream.destroy(); }
      else if (res.socket) res.socket.destroy();
    }
  });
}

async function handleRequest(req, res) {
  const url = req.url || '/';
  const qi = url.indexOf('?');
  const pathname = qi < 0 ? url : url.slice(0, qi);
  const query = qi < 0 ? '' : url.slice(qi + 1);

  if (pathname === '/healthz') return respond(res, 200, 'ok');
  if (pathname === '/readyz') {
    if (stats.draining || registry.size >= CFG.maxChannels || checkMemoryOverload()) return respond(res, 503, 'unavailable');
    return respond(res, 200, 'ready');
  }
  if (pathname.startsWith('/api/v1/metrics/')) {
    const ip = clientIp(req);
    if (isBanned(ip)) { stats.rejected++; return respondJson(res, 404, { ok: false, error: 'not found' }); }
    if (req.method !== 'GET') return respondJson(res, 404, { ok: false, error: 'not found' });
    const statUser = matchUserPath(pathname, '/api/v1/metrics/');
    if (!statUser) { noteAuthFail(ip); return respondJson(res, 404, { ok: false, error: 'not found' }); }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (/(^|&)format=prometheus(&|$)/.test(query) || /\btext\/plain\b/.test(String(req.headers.accept || ''))) {
      res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return res.end(prometheusMetrics());
    }
    res.setHeader('Content-Type', 'application/json');
    const out = snapshot();
    if (/(^|&)detail=1(&|$)/.test(query)) { // 列出当前活跃通道（最多 100 条，按存活时间排序，目标与来源均已脱敏）
      const now = Date.now();
      const list = [...registry].sort((a, b) => a.createdAt - b.createdAt).slice(0, 100).map((t) => ({
        who: t.label, state: t.state, ageSec: Math.round((now - t.createdAt) / 1000), idleSec: Math.round((now - t.lastActive) / 1000),
        remote: t.remote && t.remote.remoteAddress ? `${maskIp(t.remote.remoteAddress)}:${t.remote.remotePort}` : null, mux: t.mux.size,
      }));
      out.channels = list;
    }
    return res.end(JSON.stringify(out, null, 2));
  }

  // 内嵌式复古像素监控面板：GET /api/v1/console/<UUID>
  if (pathname.startsWith('/api/v1/console/')) {
    const ip = clientIp(req);
    if (isBanned(ip)) { stats.rejected++; return respondJson(res, 404, { ok: false, error: 'not found' }); }
    if (req.method !== 'GET') return respondJson(res, 404, { ok: false, error: 'not found' });
    const adminUser = matchUserPath(pathname, '/api/v1/console/');
    if (!adminUser) { noteAuthFail(ip); return respondJson(res, 404, { ok: false, error: 'not found' }); }
    const nonce = crypto.randomBytes(16).toString('base64');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    applyBrowserSecurityHeaders(res);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none';`);
    return res.end(renderAdminHtml(adminUser.text, nonce));
  }

  // 唯一客户端联机档案导出入口：GET /api/v1/profile/<UUID>（移除其余路径与查询参数，仅依据 User-Agent 智能识别客户端类型）
  if (pathname.startsWith('/api/v1/profile/')) {
    const ip = clientIp(req);
    if (isBanned(ip)) { stats.rejected++; return respondJson(res, 404, { ok: false, error: 'not found' }); }
    if (req.method !== 'GET') return respondJson(res, 404, { ok: false, error: 'not found' });
    const subUser = matchUserPath(pathname, '/api/v1/profile/');
    if (!subUser) { noteAuthFail(ip); return respondJson(res, 404, { ok: false, error: 'not found' }); }
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    {
      const localGateway = isLocalUpstream(req);
      const rawHost = String((localGateway && req.headers['x-forwarded-host']) || req.headers[':authority'] || req.headers.host || '127.0.0.1').split(',')[0].trim();
      let host = rawHost;
      let explicitPort = 0;
      if (rawHost.startsWith('[')) {
        const closeIdx = rawHost.indexOf(']');
        if (closeIdx > 0) {
          host = rawHost.slice(1, closeIdx);
          if (rawHost[closeIdx + 1] === ':') explicitPort = parseInt(rawHost.slice(closeIdx + 2), 10) || 0;
        }
      } else {
        const colonIdx = rawHost.lastIndexOf(':');
        if (colonIdx > 0 && /^\d+$/.test(rawHost.slice(colonIdx + 1))) {
          host = rawHost.slice(0, colonIdx);
          explicitPort = parseInt(rawHost.slice(colonIdx + 1), 10) || 0;
        }
      }
      if (!net.isIP(host) && !/^[a-zA-Z0-9._-]{1,253}$/.test(host)) host = '127.0.0.1';
      if (explicitPort < 0 || explicitPort > 65535) explicitPort = 0;
      const isLocalHost = host === 'localhost' || isPrivateIP(host);
      const hasEdgeHeader = Boolean(req.headers[CF_RAY_HEADER] || req.headers[CF_IP_HEADER]);
      const hasGatewayHeader = localGateway && Boolean(req.headers['x-forwarded-proto'] || req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
      const isEdge = hasEdgeHeader || (EDGE.enabled && !isLocalHost);
      const forwardedHttps = localGateway && String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';
      const useTls = isEdge || forwardedHttps || explicitPort === 443 || (!isLocalHost && explicitPort === 0);
      const port = explicitPort || (useTls ? 443 : CFG.port);
      // 处于跨区同步边缘或 PaaS 上游缓冲网关后方时默认锁定 packet-up（备选采用低并发稳健档），同时支持自建无缓冲 h2c 网关通过 ?mode=auto 显式导出全双工档位
      const isProxiedGateway = isEdge || (hasGatewayHeader && !isLocalHost);
      const modeOverride = ((query.match(/(?:^|&)mode=(auto|packet-up|stream-up|stream-one)(?:&|$)/) || [])[1]) || '';
      const primaryMode = modeOverride || (isProxiedGateway ? 'packet-up' : 'auto');
      const modes = [[primaryMode, '', false], ['packet-up', 'backup', isProxiedGateway]];
      const protoScheme = stageToken('scheme');
      const protoName = protoScheme.replace(/:\/\/$/, '');
      const transportType = stageToken('transport');
      const basePath = BASE === '/' ? '/' : `${BASE}telemetry`;
      const baseName = `arcade-${INSTANCE_TAG.slice(0, 4)}`;
      const playerHandle = `OP-${INSTANCE_TAG.slice(0, 6).toUpperCase()}`;
      const ua = String(req.headers['user-agent'] || '');
      const accept = String(req.headers['accept'] || '');
      const secFetchDest = String(req.headers['sec-fetch-dest'] || '');
      const isBrowser = secFetchDest === 'document' ||
        (accept.includes('text/html') && (ua.includes('Mozilla/') || ua.includes('Chrome/') || ua.includes('Safari/') || ua.includes('Firefox/')));
      const isScannerOrPreviewBot = !ua.trim() || PREVIEW_BOT_UA_RE.test(ua);
      const hasProxyHint = query.includes('format=proxy') || query.includes('export=1') || CLIENT_UA_RE.test(ua);

      // 人工审查/普通浏览器/社交预览爬虫/资产扫描器探测：统一伪装为“玩家游戏云存档与成就同步快照 (Savegame Cloud Sync)”
      if ((isBrowser || isScannerOrPreviewBot) && !hasProxyHint) {
        const b = loadBoard();
        const profileHash = crypto.createHash('sha256').update(subUser.text).digest('hex').slice(0, 12);
        const saveState = {
          status: 'ok',
          syncVersion: '2.2.0',
          profileId: `usr_${profileHash}`,
          player: playerHandle,
          syncedAt: Date.now(),
          saveSlot: 1,
          cloudBackup: {
            activeGame: 'runner',
            totalPlays: b.plays,
            achievements: ['first_blood', 'hyper_viper', 'overdrive', 'cyber_phantom', 'matrix_architect', 'ghost_hunter'],
            records: {
              snake: { high: b.snake[0] ? b.snake[0].score : 420, unlockedSkin: 'neon-cyan' },
              breakout: { high: b.breakout[0] ? b.breakout[0].score : 680, unlockedPaddle: 'wide-laser' },
              invaders: { high: b.invaders[0] ? b.invaders[0].score : 920, maxWave: 7 },
              runner: { high: b.runner[0] ? b.runner[0].score : 1280, phaseDashCount: 24 },
              tetris: { high: b.tetris[0] ? b.tetris[0].score : 1600, maxLines: 42 },
              pacman: { high: b.pacman[0] ? b.pacman[0].score : 1450, ghostsHunted: 18 },
            },
          },
          signature: crypto.createHmac('sha256', subUser.text).update('savegame-v2').digest('hex'),
        };

        if (accept.includes('text/html')) {
          res.setHeader('Cache-Control', 'no-store');
          applyBrowserSecurityHeaders(res);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; object-src 'none';");
          return res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>NEON ARCADE // CLOUD SAVE STATE</title><style>body{background:#05060c;color:#00f5d4;font-family:monospace;padding:24px;line-height:1.6}h1{color:#fee440;font-size:16px;border-bottom:1px solid #00f5d4;padding-bottom:8px}pre{background:#0a0d18;padding:16px;border-radius:6px;color:#a8ffef;border:1px solid rgba(0,245,212,.3);overflow-x:auto}</style></head><body><h1>⚡ NEON ARCADE // CLOUD SAVEGAME ARCHIVE [SLOT 1]</h1><p>已成功从街机服务器同步当前玩家云存档快照与成就校验码：</p><pre>${JSON.stringify(saveState, null, 2)}</pre></body></html>`);
        }
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.end(JSON.stringify(saveState, null, 2));
      }

      if (CLIENT_UA_RE.test(ua)) {
        const proxyBlocks = [];
        const proxyNames = [];
        const tlsSnippet = stageToken('yamlItemTls').replace('__HOST__', JSON.stringify(host));
        const extraSnippet = stageToken('yamlExtraBlock');
        const conservativeExtraSnippet = extraSnippet.replace('"8-16"', '"2-4"').replace('interval: 10', 'interval: 30');

        for (const [m, suffix, isConservative] of modes) {
          const itemName = suffix ? `${baseName}-${suffix}` : baseName;
          proxyNames.push(itemName);
          const block = [
            `  - name: ${JSON.stringify(itemName)}`,
            `    type: ${protoName}`,
            `    server: ${JSON.stringify(host)}`,
            `    port: ${port}`,
            `    uuid: ${JSON.stringify(subUser.text)}`,
            '    udp: true',
            `    tls: ${useTls}`,
          ];
          if (useTls) block.push(tlsSnippet);
          block.push(
            `    network: ${transportType}`,
            `    ${transportType}-opts:`,
            `      path: ${JSON.stringify(basePath)}`,
            `      host: ${JSON.stringify(host)}`,
            `      mode: ${m}`,
            isConservative ? conservativeExtraSnippet : extraSnippet
          );
          proxyBlocks.push(block.join('\n'));
        }

        const nameLines = proxyNames.map((n) => `      - ${JSON.stringify(n)}`).join('\n');
        const yamlText = [
          stageToken('yamlTop'),
          proxyBlocks.join('\n'),
          stageToken('yamlBottom').replace(/__NAMES__/g, nameLines),
        ].join('\n');

        sendProfileHeaders(res, 'text/yaml; charset=utf-8');
        return res.end(yamlText);
      }

      const epHost = host.includes(':') ? `[${host}]` : host;
      const uriExtraJson = stageToken('uriExtraJson');
      const conservativeUriExtra = deriveConservativeUriExtra(uriExtraJson);
      const lines = modes.map(([m, suffix, isConservative]) => {
        const q = new URLSearchParams({
          encryption: 'none',
          security: useTls ? 'tls' : 'none',
          type: transportType,
          host,
          path: basePath,
          mode: m,
          extra: isConservative ? conservativeUriExtra : uriExtraJson,
        });
        if (useTls) {
          q.set('sni', host);
          q.set('alpn', 'h2,http/1.1');
          q.set('fp', 'chrome');
        }
        const tag = encodeURIComponent(suffix ? `${baseName}-${suffix}` : baseName);
        return `${protoScheme}${subUser.text}@${epHost}:${port}?${q.toString()}#${tag}`;
      });
      const payloadText = lines.join('\n') + '\n';
      sendProfileHeaders(res, 'text/plain; charset=utf-8');
      return res.end(Buffer.from(payloadText, 'utf8').toString('base64'));
    }
  }

  if (await handleArcadeApi(req, res, pathname, query)) return;

  const inBase = pathname.startsWith(BASE) || pathname + '/' === BASE;
  if (!inBase) {
    // 静态街机前端或健康检查兜底（未知路径按 Accept 返回主题 404 页面或统一 JSON，消除 0 字节空响应）
    if (await serveStatic(req, res, pathname)) return;
    if (pathname === '/' && (req.method === 'GET' || req.method === 'HEAD')) return respond(res, 200, 'OK');
    if ((req.method === 'GET' || req.method === 'HEAD') && String(req.headers.accept || '').includes('text/html')) {
      const html404 = Buffer.from('<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>404 // NEON PIXEL ARCADE</title><style>body{background:#05060c;color:#00f5d4;font-family:monospace;display:flex;align-items:center;justify-content:center;height:90vh;margin:0}div{text-align:center;border:1px solid rgba(0,245,212,.3);padding:28px 36px;border-radius:8px;background:#0a0d18}h1{color:#ff2a85;margin:0 0 8px;font-size:22px}a{color:#fee440}</style></head><body><div><h1>404 // STAGE NOT FOUND</h1><p>Requested arcade sector is offline.</p><p><a href="/">RETURN TO LOBBY</a></p></div></body></html>', 'utf8');
      applyBrowserSecurityHeaders(res);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', html404.length);
      res.statusCode = 404;
      return res.end(req.method === 'HEAD' ? undefined : html404);
    }
    return respondJson(res, 404, { ok: false, error: 'not found' });
  }

  // 统一同步网关响应头与主动探测防御：先验路径格式与封禁状态，OPTIONS 预检采用固定标准 CORS 列表而不任意反射探测头
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    return respond(res, 204);
  }

  const rest = pathname.slice(BASE.length);
  const restSegs = rest.split('/').filter(Boolean);
  const maxSegs = restSegs[0] === 'telemetry' ? 3 : 2;
  if (restSegs.length > maxSegs) return respondJson(res, 404, { ok: false, error: 'not found' });

  const { session: sid, seq } = extractMeta(req, rest, query);
  if (sid && !SID_RE.test(sid)) return respondJson(res, 404, { ok: false, error: 'not found' });

  const ip = clientIp(req);
  const localHop = isLocalUpstream(req);
  const label = `[${maskIp(ip)}${sid ? ' ' + sid.slice(0, 8) : ''}]`;
  if (isBanned(ip)) { stats.rejected++; return respondJson(res, 404, { ok: false, error: 'not found' }); }
  if (sid && rejectedSessions.get(sid) > Date.now()) return respondJson(res, 404, { ok: false, error: 'not found' });
  if (sid && closedSessions.has(sid)) return respond(res, 410);

  // —— 上行请求：分包上行 packet-up（有 seq）/ 流式上行 stream-up（POST 无 seq）
  if (req.method === 'GET' && seq !== '' && !/^\d+$/.test(seq)) return respondJson(res, 404, { ok: false, error: 'not found' });
  const isUplink = req.method !== 'GET' || (sid && seq !== '');
  if (sid && isUplink) {
    let seqNum = 0;
    if (seq !== '') {
      seqNum = Number(seq);
      if (!/^\d+$/.test(seq) || !Number.isSafeInteger(seqNum)) return respondJson(res, 400, { ok: false, error: 'bad sequence' });
    }
    const trackIp = ip && !isPrivateIP(ip) ? ip : '';
    if (!sessions.has(sid)) {
      if (checkMemoryOverload()) { stats.rejected++; return respond(res, 503); }
      if (trackIp && (unauthGetByIp.get(trackIp) || 0) >= MAX_UNAUTH_GET_PER_IP) {
        stats.rejected++;
        return respondJson(res, 429, { ok: false, error: 'too many pending sessions' });
      }
    }
    const s = upsertSession(sid);
    if (!s) return respond(res, 503);

    if (seq === '') { // stream-up：首包预校验凭证通过后再发送 200 与填充头
      if (s.streamUp || s.nextSeq > 0 || s.pending.size) return respond(res, 409);
      s.streamUp = true;
      const pre = req._preReadStream;
      req._preReadStream = undefined;
      const it = pre ? pre.it : req[Symbol.asyncIterator]();
      const head = pre ? pre.head : await readStreamPrefix(it, 17, 3000);
      const validAuth = head.buf.length >= 17 && head.buf[0] === STAGE_REV && Boolean(findUser(head.buf.subarray(1, 17)));
      if (!validAuth) {
        if (head.buf.length > 0) {
          rejectSession(sid);
          if (s.channel) s.channel.noteFailOnce();
          else noteAuthFail(ip);
        }
        if (!head.done && (!req.httpVersionMajor || req.httpVersionMajor < 2)) {
          res.setHeader('Connection', 'close');
        }
        drain(req);
        s.close();
        return respondJson(res, 404, { ok: false, error: 'not found' });
      }
      s.markAuth();
      res.setHeader(PAD_HEADER, paddingValue());
      if (localHop) res.setHeader('X-Accel-Buffering', 'no');
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 200;
      res.flushHeaders();
      onGone(req, res, () => { if (!res.writableFinished) s.close(); });
      try { await s.whenAttached(); } catch { killStream(req); return res.end(); }
      if (!s.channel || s.channel.dead) { killStream(req); return res.end(); } // 会话在等到下行连接之前就已关闭
      try {
        await s.channel.push(head.buf);
        if (s.isAuth()) s.markAuth();
        if (!head.done) {
          for (;;) {
            const { value, done } = await it.next();
            if (done) break;
            if (value && value.length) await s.channel.push(value);
          }
        }
        s.channel.endUplink();
      } catch (e) {
        log('debug', `${s.channel.label} uplink interrupted: ${e.message}`);
        killStream(req);
        s.channel.destroy(false);
      } finally {
        req.on('error', () => {});
        drain(req);
      }
      res.end();
      return;
    }

    // packet-up：对未鉴权会话的 seq=0 首帧先流式预读 17 字节立即校验凭证，杜绝读取 16MB 大包后才验权造成的慢速内存放大
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > CFG.maxPost) return respond(res, 413);
    let reserve = (seqNum === 0 && !s.wasAuth) ? Math.min(declared || 65536, 65536) : (declared || 65536);
    try { await s.admit(seqNum, reserve); } catch (e) { return respond(res, e && e.status ? e.status : 500); }
    let payload;
    try {
      payload = extractHeaderPayload(req);
      if (req.method !== 'GET') {
        const pre = req._preReadStream;
        req._preReadStream = undefined;
        if (seqNum === 0 && !s.wasAuth && !payload) {
          const it = pre ? pre.it : req[Symbol.asyncIterator]();
          const head = pre ? pre.head : await readStreamPrefix(it, 17, 3000);
          if (head.buf.length > 0) {
            const validPkt = head.buf.length >= 17 && head.buf[0] === STAGE_REV && Boolean(findUser(head.buf.subarray(1, 17)));
            if (!validPkt) {
              rejectSession(sid);
              if (s.channel) s.channel.noteFailOnce();
              else noteAuthFail(ip);
              if (!head.done) {
                if (!req.httpVersionMajor || req.httpVersionMajor < 2) res.setHeader('Connection', 'close');
                res.once('finish', () => killStream(req));
              }
              drain(req);
              s.close();
              return respondJson(res, 404, { ok: false, error: 'not found' });
            }
            s.markAuth();
          }
          payload = head.done ? head.buf : await readRestFromIterator(it, head.buf, CFG.maxPost);
        } else if (pre) {
          const body = pre.head.done ? pre.head.buf : await readRestFromIterator(pre.it, pre.head.buf, CFG.maxPost);
          payload = payload ? Buffer.concat([payload, body]) : body;
        } else {
          const body = await readBody(req, CFG.maxPost);
          payload = payload ? Buffer.concat([payload, body]) : body;
        }
      }
      payload = payload || Buffer.alloc(0);
      if (seqNum === 0 && !s.wasAuth && payload.length > 0) {
        const validPkt = payload.length >= 17 && payload[0] === STAGE_REV && Boolean(findUser(payload.subarray(1, 17)));
        if (!validPkt) {
          rejectSession(sid);
          if (s.channel) s.channel.noteFailOnce();
          else noteAuthFail(ip);
          s.close();
          return respondJson(res, 404, { ok: false, error: 'not found' });
        }
        s.markAuth();
      }
      if (payload.length > reserve) {
        const delta = payload.length - reserve;
        await s.admit(seqNum, delta);
        reserve += delta;
      } else if (payload.length < reserve) {
        const excess = reserve - payload.length;
        s.release(excess);
        reserve -= excess;
      }
      await s.push(seqNum, payload);
    } catch (e) {
      log('debug', `${label} upload failed: ${e.message}`);
      return respond(res, e && e.status ? e.status : 500);
    } finally {
      s.release(reserve);
    }
    if (s.wasAuth) res.setHeader(PAD_HEADER, paddingValue());
    if (!payload.length) res.setHeader('Cache-Control', 'no-store');
    return respond(res, 200);
  }

  // —— 下行请求：GET /<sid>（packet-up / stream-up 的下行事件流，带 80ms 首帧预鉴权收敛与扫描器 0ms 拦截）
  if (sid && req.method === 'GET') {
    const paddedClient = hasClientPadding(req);
    const ua = String(req.headers['user-agent'] || '');
    const accept = String(req.headers['accept'] || '');
    const secFetchDest = String(req.headers['sec-fetch-dest'] || '');
    if (!sessions.has(sid) && !paddedClient) {
      if (secFetchDest === 'document' || accept.includes('text/html') || ACTIVE_SCANNER_UA_RE.test(ua) || query.includes('padding=')) {
        return respondJson(res, 404, { ok: false, error: 'not found' });
      }
    }
    if (registry.size >= CFG.maxChannels || (!sessions.has(sid) && checkMemoryOverload())) {
      stats.rejected++;
      return respond(res, 503);
    }
    const trackIp = ip && !isPrivateIP(ip) ? ip : '';
    if (trackIp && (unauthGetByIp.get(trackIp) || 0) >= MAX_UNAUTH_GET_PER_IP) {
      stats.rejected++;
      return respondJson(res, 429, { ok: false, error: 'too many pending sessions' });
    }
    const s = upsertSession(sid);
    if (!s) return respond(res, 503);
    if (s.channel || s.downPending) return respond(res, 409);
    s.downPending = true;
    let slotReleased = false;
    const releaseUnauthSlot = () => {
      if (slotReleased || !trackIp) return;
      slotReleased = true;
      const cur = (unauthGetByIp.get(trackIp) || 0) - 1;
      if (cur > 0) unauthGetByIp.set(trackIp, cur);
      else unauthGetByIp.delete(trackIp);
    };
    if (trackIp) {
      unauthGetByIp.set(trackIp, (unauthGetByIp.get(trackIp) || 0) + 1);
      if (unauthGetByIp.size > 20000) unauthGetByIp.delete(unauthGetByIp.keys().next().value);
    }
    let clientGone = false;
    onGone(req, res, () => {
      clientGone = true;
      releaseUnauthSlot();
    });
    await s.whenPreAuthSettled(80);
    s.downPending = false;
    if (clientGone || req.destroyed || res.destroyed) {
      releaseUnauthSlot();
      return;
    }
    if (s.closed) {
      releaseUnauthSlot();
      return respondJson(res, 404, { ok: false, error: 'not found' });
    }
    if (s.channel) {
      releaseUnauthSlot();
      return respond(res, 409);
    }
    // 严格仅对已完成首帧 UUID 认证的合法会话回写填充头，彻底阻断未鉴权 ?x_padding=X{64} 探测诱出响应特征头
    if (s.wasAuth) res.setHeader(PAD_HEADER, paddingValue());
    if (localHop) res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/event-stream');
    res.statusCode = 200;
    res.flushHeaders();
    const hsTimeout = s.wasAuth ? CFG.handshakeMs : (paddedClient ? Math.min(CFG.handshakeMs, 3000) : Math.min(CFG.handshakeMs, 500));
    const channel = new Channel(makeDown(res), label, ip, hsTimeout);
    channel.onAuth = () => {
      s.markAuth();
      releaseUnauthSlot();
    };
    if (s.wasAuth) releaseUnauthSlot();
    s.attach(channel);
    log('debug', `${label} downlink opened`);
    onGone(req, res, () => {
      releaseUnauthSlot();
      if (!s.wasAuth && channel.state === 'init' && channel.rx.length > 0) channel.noteFailOnce();
      log('debug', `${label} downlink closed`);
      channel.destroy(false);
      s.close();
    });
    return;
  }

  // —— 双向流模式 stream-one：POST /<base>，首包预校验凭证通过后再发送流响应头（彻底消除未授权流重置探测神谕）
  if (!sid && req.method === 'POST') {
    if (registry.size >= CFG.maxChannels || checkMemoryOverload()) { stats.rejected++; return respond(res, 503); }
    const pre = req._preReadStream;
    req._preReadStream = undefined;
    const it = pre ? pre.it : req[Symbol.asyncIterator]();
    const head = pre ? pre.head : await readStreamPrefix(it, 17, 3000);
    const validAuth = head.buf.length >= 17 && head.buf[0] === STAGE_REV && Boolean(findUser(head.buf.subarray(1, 17)));
    if (!validAuth) {
      if (head.buf.length > 0) noteAuthFail(ip);
      if (!head.done && (!req.httpVersionMajor || req.httpVersionMajor < 2)) {
        res.setHeader('Connection', 'close');
      }
      drain(req);
      return respondJson(res, 404, { ok: false, error: 'not found' });
    }

    res.setHeader(PAD_HEADER, paddingValue());
    if (localHop) res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'text/event-stream');
    res.statusCode = 200;
    res.flushHeaders();
    const channel = new Channel(makeDown(res), label, ip);
    onGone(req, res, () => channel.destroy(false));
    try {
      await channel.push(head.buf);
      if (!head.done) {
        for (;;) {
          const { value, done } = await it.next();
          if (done) break;
          if (value && value.length) await channel.push(value);
        }
      }
      channel.endUplink();
    } catch (e) {
      log('debug', `${channel.label} uplink ended: ${e.message}`);
      channel.destroy(false);
      killStream(req);
    } finally {
      req.on('error', () => {});
      drain(req);
    }
    return;
  }

  // 其它（如浏览器直接访问无会话的 GET/HEAD 或探测扫描）：优先展示街机前端静态页，API 路径回退至游戏实时遥测 JSON
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (await serveStatic(req, res, pathname)) return;
    if (inBase) {
      const buf = getPulseBuffer();
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Length', buf.length);
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    return respond(res, 200, 'OK');
  }
  return respondJson(res, 405, { ok: false, error: 'method not allowed' });
}

module.exports = { handler, handleRequest, extractMeta, extractHeaderPayload, clientIp, readBody, unauthGetByIp, SID_RE, hasClientPadding, makeDown, POLY_META_NAME };
