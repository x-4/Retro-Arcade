'use strict';
// 网络与零拷贝缓冲工具：ChunkList 零拷贝队列、内网地址过滤、通用帧地址编解码、DNS 缓存、Happy Eyeballs 双栈并发连接

const net = require('net');
const dgram = require('dgram');
const dns = require('dns');
const https = require('https');
const { CFG } = require('./config');
const { log } = require('./log');
const { registerInterval } = require('./stats');

// ───────────────────────────── 零拷贝分块缓冲区 (ChunkList) ─────────────────────────────
class ChunkList {
  constructor() {
    this.chunks = [];
    this.headIdx = 0;
    this.headOff = 0;
    this.length = 0;
  }

  push(buf) {
    if (!buf || !buf.length) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  clear() {
    this.chunks.length = 0;
    this.headIdx = 0;
    this.headOff = 0;
    this.length = 0;
  }

  readUInt8(off = 0) {
    let idx = off + this.headOff;
    for (let i = this.headIdx; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      if (idx < c.length) return c[idx];
      idx -= c.length;
    }
    return 0;
  }

  readUInt16BE(off = 0) {
    if (this.headIdx < this.chunks.length && this.headOff + off + 2 <= this.chunks[this.headIdx].length) {
      return this.chunks[this.headIdx].readUInt16BE(this.headOff + off);
    }
    return (this.readUInt8(off) << 8) | this.readUInt8(off + 1);
  }

  // 零拷贝或最小化拷贝预览前 n 个字节（不消费）
  peek(n) {
    if (n <= 0 || this.length === 0) return Buffer.alloc(0);
    const len = Math.min(n, this.length);
    const first = this.chunks[this.headIdx];
    if (first.length - this.headOff >= len) {
      return first.subarray(this.headOff, this.headOff + len);
    }
    const out = Buffer.allocUnsafe(len);
    let copied = 0;
    let cIdx = this.headIdx;
    let cOff = this.headOff;
    while (copied < len && cIdx < this.chunks.length) {
      const c = this.chunks[cIdx];
      const avail = c.length - cOff;
      const take = Math.min(avail, len - copied);
      c.copy(out, copied, cOff, cOff + take);
      copied += take;
      cIdx++;
      cOff = 0;
    }
    return out;
  }

  // O(1) 游标推进消费前 n 个字节（满 32 块批量压缩一次数组，消除高频 shift 移位开销）
  consume(n) {
    if (n <= 0) return;
    if (n >= this.length) {
      this.clear();
      return;
    }
    this.length -= n;
    let rem = n;
    while (rem > 0 && this.headIdx < this.chunks.length) {
      const first = this.chunks[this.headIdx];
      const avail = first.length - this.headOff;
      if (rem < avail) {
        this.headOff += rem;
        break;
      }
      rem -= avail;
      this.chunks[this.headIdx] = null;
      this.headIdx++;
      this.headOff = 0;
    }
    if (this.headIdx >= 32 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIdx);
      this.headIdx = 0;
    }
  }

  // 取出并消费前 n 个字节
  take(n) {
    const out = this.peek(n);
    this.consume(out.length);
    return out;
  }

  // 取出全部剩余数据并清空
  drainAll() {
    if (this.length === 0) return Buffer.alloc(0);
    return this.take(this.length);
  }
}

function normalizeIp(ip) {
  const s = String(ip || '').trim().replace(/^::ffff:/i, '');
  const fam = net.isIP(s);
  if (!fam) return '';
  return fam === 6 ? s.toLowerCase() : s;
}

function isPrivateIPv4Parts(a, b, c, d) {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19));
}

function expandIPv6Groups(host) {
  const zone = host.indexOf('%');
  const clean = (zone >= 0 ? host.slice(0, zone) : host).toLowerCase();
  const halves = clean.split('::');
  if (halves.length > 2) return null;
  const parseSide = (str) => {
    if (!str) return [];
    const parts = str.split(':');
    const out = [];
    for (const p of parts) {
      if (p.includes('.')) {
        const v4 = p.split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        const v = parseInt(p, 16);
        if (Number.isNaN(v) || v < 0 || v > 0xffff) return null;
        out.push(v);
      }
    }
    return out;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 0 : missing !== 0) return null;
  return [...left, ...new Array(Math.max(0, missing)).fill(0), ...right];
}

function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b, c, d] = ip.split('.').map(Number);
    return isPrivateIPv4Parts(a, b, c, d);
  }
  if (net.isIPv6(ip)) {
    const g = expandIPv6Groups(ip);
    if (!g) return true;
    if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
    // 旧式 IPv4 兼容地址 ::/96、IPv4 映射地址 ::ffff:0:0/96 与 SIIT 转换地址 ::ffff:0:0:0/96
    if (g.slice(0, 6).every((x) => x === 0)) {
      return isPrivateIPv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isPrivateIPv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIPv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 1) return true;
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        return isPrivateIPv4Parts(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
      }
    }
    if (g[0] === 0x2002) {
      return isPrivateIPv4Parts(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
    }
    // Teredo 2001:0000::/32、文档段 2001:db8::/32 与 RFC 6666 黑洞段 100::/64
    if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) return true;
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return false;
}

// 受信任公网 Anycast 边缘回源网段校验（用于在通用 Web 网关场景下鉴别真实边缘回源与客户端伪造头）
const EDGE_RELAY_V4_CIDRS = [
  [0xad_f5_30_00, 20], // 173.245.48.0/20
  [0x67_15_f4_00, 22], // 103.21.244.0/22
  [0x67_16_c8_00, 22], // 103.22.200.0/22
  [0x67_1f_04_00, 22], // 103.31.4.0/22
  [0x8d_65_40_00, 18], // 141.101.64.0/18
  [0x6c_a2_c0_00, 18], // 108.162.192.0/18
  [0xbe_5d_f0_00, 20], // 190.93.240.0/20
  [0xbc_72_60_00, 20], // 188.114.96.0/20
  [0xc5_ea_f0_00, 22], // 197.234.240.0/22
  [0xc6_29_80_00, 17], // 198.41.128.0/17
  [0xa2_9e_00_00, 15], // 162.158.0.0/15
  [0x68_10_00_00, 13], // 104.16.0.0/13
  [0x68_18_00_00, 14], // 104.24.0.0/14
  [0xac_40_00_00, 13], // 172.64.0.0/13
  [0x83_00_48_00, 22], // 131.0.72.0/22
].map(([base, bits]) => [base >>> 0, (0xffffffff << (32 - bits)) >>> 0]);

function isTrustedEdgeRelayIp(ip) {
  const clean = String(ip || '').trim().replace(/^::ffff:/i, '');
  if (net.isIPv4(clean)) {
    const [a, b, c, d] = clean.split('.').map(Number);
    const num = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
    for (let i = 0; i < EDGE_RELAY_V4_CIDRS.length; i++) {
      const [base, mask] = EDGE_RELAY_V4_CIDRS[i];
      if (((num & mask) >>> 0) === base) return true;
    }
    return false;
  }
  if (net.isIPv6(clean)) {
    const g = expandIPv6Groups(clean);
    if (!g) return false;
    if (g[0] === 0x2400 && g[1] === 0xcb00) return true;
    if (g[0] === 0x2606 && g[1] === 0x4700) return true;
    if (g[0] === 0x2803 && g[1] === 0xf800) return true;
    if (g[0] === 0x2405 && (g[1] === 0xb500 || g[1] === 0x8100)) return true;
    if (g[0] === 0x2a06 && (g[1] & 0xfff8) === 0x98c0) return true;
    if (g[0] === 0x2c0f && g[1] === 0xf248) return true;
  }
  return false;
}

// 解析通用帧地址：port(2) + type(1) + addr。数据不足返回 null
function parseAddrPort(buf, off) {
  if (buf.length < off + 4) return null;
  const port = buf.readUInt16BE(off);
  const type = buf[off + 2];
  let p = off + 3;
  let host;
  if (type === 1) {
    if (buf.length < p + 4) return null;
    host = `${buf[p]}.${buf[p + 1]}.${buf[p + 2]}.${buf[p + 3]}`;
    p += 4;
  } else if (type === 2) {
    if (buf.length < p + 1) return null;
    const len = buf[p];
    if (len === 0) return { error: 'empty domain' };
    if (buf.length < p + 1 + len) return null;
    host = buf.toString('utf8', p + 1, p + 1 + len);
    if (host.length > 1 && host.endsWith('.')) host = host.slice(0, -1);
    if (!host || !/^[A-Za-z0-9._-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
      return { error: 'invalid domain' };
    }
    p += 1 + len;
  } else if (type === 3) {
    if (buf.length < p + 16) return null;
    const parts = [];
    for (let i = 0; i < 8; i++) parts.push(buf.readUInt16BE(p + i * 2).toString(16));
    host = parts.join(':');
    p += 16;
  } else {
    return { error: 'unknown address type ' + type };
  }
  return { host, port, next: p };
}

function encodeAddrPort(host, port) {
  const head = Buffer.allocUnsafe(2);
  head.writeUInt16BE(port);
  if (net.isIPv4(host)) {
    const parts = host.split('.');
    return Buffer.from([head[0], head[1], 1, +parts[0], +parts[1], +parts[2], +parts[3]]);
  }
  if (net.isIPv6(host)) {
    const g = expandIPv6Groups(host);
    if (g) {
      const b = Buffer.allocUnsafe(19);
      b[0] = head[0]; b[1] = head[1]; b[2] = 3;
      for (let i = 0; i < 8; i++) b.writeUInt16BE(g[i], 3 + i * 2);
      return b;
    }
  }
  const name = Buffer.from(host);
  return Buffer.concat([head, Buffer.from([2, name.length]), name]);
}

function waitDrain(sock) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      sock.off('drain', onDrain);
      sock.off('close', onClose);
      sock.off('error', onClose);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); reject(new Error('socket closed')); };
    sock.once('drain', onDrain);
    sock.once('close', onClose);
    sock.once('error', onClose);
  });
}

// ───────────────────────────── 加密 DNS (DoH) 多服务源并发优选与双栈 SWR 缓存池 ─────────────────────────────
const dohAgent = new https.Agent({ keepAlive: true, maxSockets: 64, maxFreeSockets: 16, timeout: 5000 });
process.on('exit', () => dohAgent.destroy());
const CF_DOH_HOST = Buffer.from('Y2xvdWRmbGFyZS1kbnMuY29t', 'base64').toString('utf8');

const DOH_PROVIDERS = [
  { name: 'cf-1', ip: '1.1.1.1', sni: CF_DOH_HOST, path: (h, t) => `/dns-query?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/dns-json', host: CF_DOH_HOST }, cooldownUntil: 0 },
  { name: 'cf-2', ip: '1.0.0.1', sni: CF_DOH_HOST, path: (h, t) => `/dns-query?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/dns-json', host: CF_DOH_HOST }, cooldownUntil: 0 },
  { name: 'gg-1', ip: '8.8.8.8', sni: 'dns.google', path: (h, t) => `/resolve?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/dns-json', host: 'dns.google' }, cooldownUntil: 0 },
  { name: 'gg-2', ip: '8.8.4.4', sni: 'dns.google', path: (h, t) => `/resolve?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/dns-json', host: 'dns.google' }, cooldownUntil: 0 },
  { name: 'ali-1', ip: '223.5.5.5', sni: 'dns.alidns.com', path: (h, t) => `/resolve?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/json', host: 'dns.alidns.com' }, cooldownUntil: 0 },
  { name: 'ali-2', ip: '223.6.6.6', sni: 'dns.alidns.com', path: (h, t) => `/resolve?name=${encodeURIComponent(h)}&type=${t}`, headers: { accept: 'application/json', host: 'dns.alidns.com' }, cooldownUntil: 0 },
];
let preferredDohIdx = 0;
let dohConsecutiveFails = 0;
let dohBypassUntil = 0;
const DOH_FAIL_THRESHOLD = 3;
const DOH_BYPASS_MS = 60000;

function getDohHealth() {
  return {
    consecutiveFails: dohConsecutiveFails,
    bypassed: Date.now() < dohBypassUntil,
  };
}

function queryDohSingle(prov, host, type) {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: prov.ip,
      port: 443,
      path: prov.path(host, type),
      agent: dohAgent,
      headers: prov.headers,
      servername: prov.sni,
      timeout: 3500,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        if (data.length + c.length > 65536) {
          req.destroy(new Error('DoH payload exceeded 64KB'));
          return;
        }
        data += c;
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('DoH status ' + res.statusCode));
        try {
          const json = JSON.parse(data);
          const ans = json && Array.isArray(json.Answer) ? json.Answer : [];
          const list = [];
          for (const a of ans) {
            if (a.type === 1 && net.isIPv4(a.data)) list.push({ address: a.data, family: 4 });
            else if (a.type === 28 && net.isIPv6(a.data)) list.push({ address: a.data, family: 6 });
          }
          list.rcode = json && typeof json.Status === 'number' ? json.Status : -1;
          resolve(list);
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function queryDohMulti(host) {
  const clean = host.toLowerCase().trim();
  if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local')) {
    return Promise.resolve([{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]);
  }
  if (Date.now() < dohBypassUntil) {
    return dns.promises.lookup(host, { all: true });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let inFlight = 0;
    const nowTs = Date.now();
    const allIdxs = [preferredDohIdx, ...DOH_PROVIDERS.map((_, i) => i).filter((i) => i !== preferredDohIdx)];
    const order = [
      ...allIdxs.filter((i) => DOH_PROVIDERS[i].cooldownUntil <= nowTs),
      ...allIdxs.filter((i) => DOH_PROVIDERS[i].cooldownUntil > nowTs),
    ];
    let idx = 0;
    const staggerTimers = new Set();

    const cleanup = () => {
      for (const t of staggerTimers) clearTimeout(t);
      staggerTimers.clear();
    };

    const fallbackLocalDns = (countFailure = true) => {
      if (countFailure) {
        dohConsecutiveFails++;
        if (dohConsecutiveFails >= DOH_FAIL_THRESHOLD) {
          dohBypassUntil = Date.now() + DOH_BYPASS_MS;
          log('debug', 'DoH unavailable, bypassing to system DNS for 60s');
        }
      }
      dns.promises.lookup(host, { all: true }).then(resolve).catch(reject);
    };

    const tryNext = () => {
      if (settled || idx >= order.length) return;
      const provIdx = order[idx++];
      const prov = DOH_PROVIDERS[provIdx];
      inFlight++;

      Promise.allSettled([
        queryDohSingle(prov, clean, 'A'),
        queryDohSingle(prov, clean, 'AAAA'),
      ]).then((results) => {
        inFlight--;
        if (settled) return;
        const list = [];
        let nxdomainCount = 0;
        for (const r of results) {
          if (r.status === 'fulfilled' && Array.isArray(r.value)) {
            list.push(...r.value);
            if (r.value.rcode === 3) nxdomainCount++;
          }
        }
        if (list.length > 0) {
          settled = true;
          cleanup();
          prov.cooldownUntil = 0;
          preferredDohIdx = provIdx;
          dohConsecutiveFails = 0;
          dohBypassUntil = 0;
          resolve(list);
          return;
        }
        // 权威 NXDOMAIN (Status === 3) 快速短路：无需继续轮询其余 5 组 DoH 源（消除 12 倍请求放大），仅做一次本地 /etc/hosts 兜底
        if (nxdomainCount === results.length) {
          settled = true;
          cleanup();
          prov.cooldownUntil = 0;
          dohConsecutiveFails = 0;
          dohBypassUntil = 0;
          fallbackLocalDns(false);
          return;
        }
        if (results.every((r) => r.status === 'rejected')) {
          prov.cooldownUntil = Date.now() + 60000;
        }
        if (idx < order.length) {
          tryNext();
        } else if (inFlight === 0) {
          settled = true;
          cleanup();
          fallbackLocalDns();
        }
      }).catch(() => {
        inFlight--;
        if (settled) return;
        if (idx < order.length) {
          tryNext();
        } else if (inFlight === 0) {
          settled = true;
          cleanup();
          fallbackLocalDns();
        }
      });

      if (idx < order.length && !settled) {
        const t = setTimeout(() => {
          staggerTimers.delete(t);
          tryNext();
        }, 250);
        t.unref();
        staggerTimers.add(t);
      }
    };

    tryNext();
  });
}

// 带 Stale-While-Revalidate (SWR) 与 LRU 的双栈 DNS 缓存池：
// 软 TTL 60 秒（0ms 命中），宽限期 300 秒（立即返回旧记录并后台静默刷新），失败负缓存 3 秒，并发同名查询自动合并
const dnsCache = new Map();
const DNS_SOFT_TTL_MS = 60000;
const DNS_STALE_TTL_MS = 300000;
const DNS_NEG_TTL_MS = 3000;
const DNS_MAX_ENTRIES = 2048;

function interleaveAddresses(list, preferredIp) {
  const v4 = [];
  const v6 = [];
  let pref = null;
  for (const item of list) {
    if (preferredIp && item.address === preferredIp && !pref) {
      pref = item;
    } else if (item.family === 4) {
      v4.push(item);
    } else {
      v6.push(item);
    }
  }
  const out = [];
  if (pref) out.push(pref);
  // RFC 8305 Happy Eyeballs v2 双栈交替穿插排列（IPv4 与 IPv6 轮流尝试，避免全单栈连接超时造成首包延迟）
  const maxLen = Math.max(v4.length, v6.length);
  for (let i = 0; i < maxLen; i++) {
    if (i < v4.length) out.push(v4[i]);
    if (i < v6.length) out.push(v6[i]);
  }
  return out;
}

function fetchDnsList(host, entry) {
  entry.refreshing = true;
  const p = queryDohMulti(host).then((list) => {
    if (!Array.isArray(list) || list.length === 0) throw new Error('dns empty result for ' + host);
    const now = Date.now();
    entry.rawList = list;
    entry.pubList = list.filter((a) => !isPrivateIP(a.address));
    entry.exp = now + DNS_SOFT_TTL_MS;
    entry.staleExp = now + DNS_STALE_TTL_MS;
    entry.refreshing = false;
    return interleaveAddresses(list, entry.fastIp);
  }).catch((err) => {
    entry.refreshing = false;
    if (!entry.rawList) {
      entry.exp = Date.now() + DNS_NEG_TTL_MS;
      entry.staleExp = entry.exp;
    }
    throw err;
  });
  entry.p = p;
  return p;
}

function lookupAll(rawHost) {
  const host = String(rawHost || '').trim().toLowerCase().replace(/\.$/, '');
  const now = Date.now();
  const c = dnsCache.get(host);
  if (c) {
    if (dnsCache.size > (DNS_MAX_ENTRIES >> 1)) {
      dnsCache.delete(host);
      dnsCache.set(host, c);
    }
    if (c.exp > now) {
      if (c.rawList) return Promise.resolve(interleaveAddresses(c.rawList, c.fastIp));
      return c.p;
    }
    if (c.staleExp > now && c.rawList) {
      if (!c.refreshing) fetchDnsList(host, c).catch(() => {});
      return Promise.resolve(interleaveAddresses(c.rawList, c.fastIp));
    }
  }
  const prevFastIp = c && c.fastIp ? c.fastIp : '';
  const entry = {
    exp: now + DNS_SOFT_TTL_MS,
    staleExp: now + DNS_STALE_TTL_MS,
    p: null,
    rawList: null,
    pubList: null,
    fastIp: prevFastIp,
    refreshing: false,
  };
  if (dnsCache.size >= DNS_MAX_ENTRIES) dnsCache.delete(dnsCache.keys().next().value);
  dnsCache.set(host, entry);
  return fetchDnsList(host, entry);
}

async function resolvePublicOrAll(host) {
  const rawList = await lookupAll(host);
  if (!CFG.blockPrivate) return { rawList, pubList: rawList };
  const c = dnsCache.get(host);
  if (c && c.rawList) {
    if (!c.pubList) c.pubList = c.rawList.filter((a) => !isPrivateIP(a.address));
    return { rawList, pubList: interleaveAddresses(c.pubList, c.fastIp) };
  }
  return { rawList, pubList: rawList.filter((a) => !isPrivateIP(a.address)) };
}

async function resolveHost(host) {
  if (net.isIP(host)) {
    if (CFG.blockPrivate && isPrivateIP(host)) throw new Error('blocked private address ' + host);
    return { address: host, family: net.isIP(host) };
  }
  const { rawList, pubList: list } = await resolvePublicOrAll(host);
  if (list.length === 0) {
    if (rawList.length > 0) throw new Error('blocked private address ' + rawList[0].address);
    throw new Error('unable to resolve ' + host);
  }
  const res = list.find((a) => a.family === 4) || list[0];
  if (!res || !res.address) throw new Error('unable to resolve ' + host);
  return res;
}

// Happy Eyeballs (RFC 8305) 双栈快速并发回退连接器：
// 首选 IP 若 250ms 内未完成握手，自动并发尝试备选 IP，首个成功者胜出并缓存为该域名的优选 IP
// 出站高危/滥用端口拦截表：阻断邮件垃圾外发、内网共享扫描、BT 流量及 UDP 反射放大端口，保护宿主机信誉
const DANGEROUS_OUTBOUND_PORTS = new Set([
  23, 25, 135, 137, 138, 139, 445, 465, 587,
  3333, 4444, 5555, 7777, 14433, 14444,
  6881, 6882, 6883, 6884, 6885, 6886, 6887, 6888, 6889,
]);
const DANGEROUS_UDP_ONLY_PORTS = new Set([1900, 11211]);

// 全局出站套接字句柄水位保护：确保小配额容器环境始终为主监听器与 /healthz 本地自检预留安全句柄余量
let activeOutboundFds = 0;
function getActiveOutboundFds() { return activeOutboundFds; }
function trackOutboundFd(emitter) {
  activeOutboundFds++;
  let released = false;
  const dec = () => {
    if (released) return;
    released = true;
    activeOutboundFds = Math.max(0, activeOutboundFds - 1);
  };
  emitter.once('close', dec);
  return dec;
}

function isBlockedOutboundPort(port, isUdp = false) {
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1 || p > 65535) return true;
  if (DANGEROUS_OUTBOUND_PORTS.has(p)) return true;
  if (isUdp && DANGEROUS_UDP_ONLY_PORTS.has(p)) return true;
  return false;
}

async function connectTcp(host, port, onCancelRegister) {
  if (isBlockedOutboundPort(port, false)) {
    throw new Error('blocked dangerous outbound port ' + port);
  }
  if (activeOutboundFds >= (CFG.maxOutboundFds ?? 4096)) {
    throw new Error('outbound fd limit reached');
  }
  const check = (ip) => {
    if (CFG.blockPrivate && isPrivateIP(ip)) return new Error('blocked private address ' + ip);
    return null;
  };
  let candidates;
  if (net.isIP(host)) {
    const e = check(host);
    if (e) throw e;
    candidates = [{ address: host, family: net.isIP(host) }];
  } else {
    const { rawList, pubList } = await resolvePublicOrAll(host);
    if (pubList.length === 0) {
      if (rawList.length > 0) throw new Error('blocked private address ' + rawList[0].address);
      throw new Error('unable to resolve ' + host);
    }
    candidates = pubList.slice(0, 4);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let inFlight = 0;
    let nextIdx = 0;
    let staggerTimer = null;
    let timeoutTimer = null;
    let lastErr = new Error('connect failed');
    const sockets = new Set();

    const cleanupAll = (winner) => {
      if (staggerTimer) { clearTimeout(staggerTimer); staggerTimer = null; }
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      for (const s of sockets) {
        if (s !== winner && !s.destroyed) {
          try { s.destroy(); } catch {}
        }
      }
      sockets.clear();
    };

    if (typeof onCancelRegister === 'function') {
      onCancelRegister(() => {
        if (settled) return;
        settled = true;
        cleanupAll(null);
        reject(new Error('connect aborted'));
      });
    }

    const tryNext = () => {
      if (settled || nextIdx >= candidates.length) return;
      const cand = candidates[nextIdx++];
      inFlight++;
      const sock = net.connect({ host: cand.address, port, family: cand.family, allowHalfOpen: true });
      sockets.add(sock);

      const onConnect = () => {
        if (settled) { sock.destroy(); return; }
        settled = true;
        sock.removeListener('error', onErr);
        cleanupAll(sock);
        trackOutboundFd(sock);
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 30000);
        const cacheEntry = dnsCache.get(host);
        if (cacheEntry) cacheEntry.fastIp = cand.address;
        resolve(sock);
      };

      const onErr = (err) => {
        sockets.delete(sock);
        inFlight--;
        lastErr = err || lastErr;
        const cacheEntry = dnsCache.get(host);
        if (cacheEntry && cacheEntry.fastIp === cand.address) cacheEntry.fastIp = '';
        if (settled) return;
        if (nextIdx < candidates.length) {
          if (staggerTimer) { clearTimeout(staggerTimer); staggerTimer = null; }
          tryNext();
        } else if (inFlight === 0) {
          settled = true;
          cleanupAll(null);
          reject(lastErr);
        }
      };

      sock.once('connect', onConnect);
      sock.once('error', onErr);

      if (nextIdx < candidates.length) {
        staggerTimer = setTimeout(tryNext, 200);
        staggerTimer.unref();
      }
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupAll(null);
      reject(new Error('connect timeout'));
    }, CFG.connectTimeoutMs);
    timeoutTimer.unref();

    tryNext();
  });
}

// ───────────────────────────── 数据报房间中继 (DatagramRelay) ─────────────────────────────
class DatagramRelay {
  constructor(onMessage, onError) {
    this.onMessage = onMessage;
    this.onError = onError || null;
    this.socks = {};
    this.closed = false;
    this.lastActive = Date.now();
    this.cachedHost = '';
    this.cachedAddr = '';
    this.cachedFamily = 4;
    this.cachedExp = 0;
  }
  _sock(family) {
    let s = this.socks[family];
    if (s) return s;
    if (activeOutboundFds >= (CFG.maxOutboundFds ?? 4096)) {
      throw new Error('outbound fd limit reached');
    }
    s = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
    trackOutboundFd(s);
    s.on('message', (msg, rinfo) => {
      if (!this.closed) {
        this.lastActive = Date.now();
        this.onMessage(rinfo.address, rinfo.port, msg);
      }
    });
    s.on('error', (e) => {
      log('debug', 'dgram error', e.message);
      if (!this.closed && this.onError) this.onError(e);
    });
    s.bind(0);
    this.socks[family] = s;
    return s;
  }
  _sendResolved(address, family, port, data) {
    let sock;
    try {
      sock = this._sock(family);
    } catch (e) {
      if (!this.closed && this.onError) this.onError(e);
      return;
    }
    sock.send(data, Number(port), address, (e) => {
      if (e) {
        log('debug', 'dgram send error', e.message);
        if (!this.closed && this.onError) this.onError(e);
      }
    });
  }
  async send(host, port, data) {
    if (this.closed) return;
    if (isBlockedOutboundPort(port, true)) {
      throw new Error('blocked dangerous outbound port ' + port);
    }
    const now = Date.now();
    this.lastActive = now;
    if (host === this.cachedHost && now < this.cachedExp) {
      this._sendResolved(this.cachedAddr, this.cachedFamily, port, data);
      return;
    }
    const { address, family } = await resolveHost(host);
    if (this.closed) return;
    this.cachedHost = host;
    this.cachedAddr = address;
    this.cachedFamily = family;
    this.cachedExp = Date.now() + 30000;
    this._sendResolved(address, family, port, data);
  }
  close() {
    this.closed = true;
    for (const s of Object.values(this.socks)) { try { s.close(); } catch {} }
    this.socks = {};
  }
}

// 定期清理超出宽限期的 DNS 缓存
registerInterval(() => {
  const now = Date.now();
  for (const [h, e] of dnsCache) if ((e.staleExp || e.exp) <= now) dnsCache.delete(h);
}, 30000);

const unpackEndpointMeta = parseAddrPort;
const packEndpointMeta = encodeAddrPort;

module.exports = {
  ChunkList,
  DatagramRelay,
  normalizeIp,
  isPrivateIP,
  isTrustedEdgeRelayIp,
  isBlockedOutboundPort,
  unpackEndpointMeta,
  packEndpointMeta,
  parseAddrPort,
  encodeAddrPort,
  waitDrain,
  dnsCache,
  lookupAll,
  resolveHost,
  connectTcp,
  getActiveOutboundFds,
  queryDohMulti,
  getDohHealth,
  dohAgent,
};
