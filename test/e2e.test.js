'use strict';
// 全链路工业级回归测试套件：
// 覆盖流式同步协议 (h1/h2c, TCP/UDP/Mux) + 静态缓存/Gzip/ETag + 街机能量场/SSE/遥测帧与限流 + SSRF 防护 +
// 暴力破解封禁 + 会话墓碑 410 + Prometheus 指标 + /readyz 探针 + 边缘同步守护与 SHA256 校验
const { spawn } = require('child_process');
const net = require('net');
const dgram = require('dgram');
const http = require('http');
const http2 = require('http2');
const crypto = require('crypto');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const assert = require('assert');
const { ChunkList, DatagramRelay, normalizeIp, isPrivateIP, isTrustedEdgeRelayIp, isBlockedOutboundPort, encodeAddrPort, parseAddrPort, connectTcp, getActiveOutboundFds, resolveHost, lookupAll, dnsCache, queryDohMulti, getDohHealth } = require('../src/netutil');
const { noteAuthFail, isBanned, authFails, maskIp } = require('../src/security');
const { CFG, extractToken, stageToken, checkConfig, computeMemoryProfile, deriveConservativeUriExtra } = require('../src/config');
const { Session, getTotalReserved, globalCapWaiters } = require('../src/session');
const { bgTimers } = require('../src/stats');
const { fileSha256, redactTokenText, detectOriginPortMismatch, probeMetricsStream } = require('../src/edge');
const { Channel, TokenBucket } = require('../src/channel');
const { extractMeta, extractHeaderPayload, readBody, unauthGetByIp, clientIp, SID_RE, hasClientPadding, makeDown, POLY_META_NAME } = require('../src/router');

const ENTRY = path.resolve(__dirname, '../index.js');
const UUID = crypto.randomUUID();
const PORT = 19000 + Math.floor(Math.random() * 1000);
const PATHP = '/api/v1';

function frameHeader(cmd, host, port, uuid = UUID) {
  const id = Buffer.from(uuid.replace(/-/g, ''), 'hex');
  const parts = [Buffer.from([0]), id, Buffer.from([0, cmd])];
  if (cmd !== 3) {
    const p = Buffer.alloc(2); p.writeUInt16BE(port);
    parts.push(p, Buffer.from([1]), Buffer.from(host.split('.').map(Number)));
  }
  return Buffer.concat(parts);
}

function collector() {
  let buf = Buffer.alloc(0); const waiters = [];
  return {
    push(c) { buf = Buffer.concat([buf, c]); waiters.splice(0).forEach((w) => w()); },
    async take(n, ms = 5000) {
      const end = Date.now() + ms;
      while (buf.length < n) {
        if (Date.now() > end) throw new Error(`timeout waiting ${n} bytes, have ${buf.length}`);
        await new Promise((r) => { waiters.push(r); setTimeout(r, 50); });
      }
      const out = buf.subarray(0, n); buf = buf.subarray(n); return out;
    },
  };
}

function makeClient(h2) {
  if (h2) {
    const sess = http2.connect(`http://127.0.0.1:${PORT}`);
    sess.on('error', () => {});
    return {
      request(method, reqPath, headers = {}) {
        const st = sess.request({ ':method': method, ':path': reqPath, ...headers });
        st.on('error', () => {});
        const respP = new Promise((res) => st.on('response', (h) => res({ status: h[':status'], headers: h, body: st })));
        return { write: (b) => st.write(b), end: (b) => st.end(b), resp: respP, abort: () => st.close() };
      },
      close() { sess.close(); },
    };
  }
  const agent = new http.Agent({ keepAlive: true });
  return {
    request(method, reqPath, headers = {}) {
      const req = http.request({ host: '127.0.0.1', port: PORT, method, path: reqPath, headers, agent });
      req.on('error', () => {});
      const respP = new Promise((res) => req.on('response', (r) => {
        r.on('error', () => {});
        res({ status: r.statusCode, headers: r.headers, body: r });
      }));
      if (method === 'GET') req.end();
      else req.flushHeaders();
      return { write: (b) => req.write(b), end: (b) => req.end(b), resp: respP, abort: () => req.destroy() };
    },
    close() { agent.destroy(); },
  };
}

async function streamOne(h2, header, payload, expectLen) {
  const c = makeClient(h2);
  const r = c.request('POST', PATHP + '/');
  r.write(Buffer.concat([header, payload]));
  const { status, headers, body } = await r.resp;
  assert.strictEqual(status, 200);
  assert.strictEqual(headers['content-type'], 'text/event-stream');
  assert.strictEqual(headers['content-disposition'], undefined);
  assert.strictEqual(headers['accept-ranges'], undefined);
  const col = collector(); body.on('data', (d) => col.push(d));
  const head = await col.take(2); assert.deepStrictEqual([...head], [0, 0]);
  const data = await col.take(expectLen);
  r.end(); r.abort(); c.close();
  return data;
}

async function packetUp(h2, header, chunks, expectLen) {
  const c = makeClient(h2);
  const sid = crypto.randomUUID();
  const g = c.request('GET', `${PATHP}/${sid}`);
  const pkts = [header, ...chunks];
  const order = pkts.map((_, i) => i).reverse();
  const posts = order.map((i) => {
    const r = c.request('POST', `${PATHP}/${sid}/${i}`, { 'content-length': pkts[i].length });
    r.end(pkts[i]);
    return r.resp.then((x) => {
      if (!h2 && x.status === 200) assert.strictEqual(x.headers['content-length'], '0');
      x.body.resume();
      return x.status;
    });
  });
  const { status, headers, body } = await g.resp;
  assert.strictEqual(status, 200);
  assert.strictEqual(headers['content-type'], 'text/event-stream');
  assert.strictEqual(headers['content-disposition'], undefined);
  assert.strictEqual(headers['accept-ranges'], undefined);
  const col = collector(); body.on('data', (d) => col.push(d));
  const sts = await Promise.all(posts);
  assert.ok(sts.every((s) => s === 200), 'post status ' + sts);
  const head = await col.take(2); assert.deepStrictEqual([...head], [0, 0]);
  const data = await col.take(expectLen);
  g.abort(); c.close();
  return { data, sid };
}

async function streamUp(h2, header, payload, expectLen) {
  const c = makeClient(h2);
  const sid = crypto.randomUUID();
  const g = c.request('GET', `${PATHP}/${sid}`);
  const u = c.request('POST', `${PATHP}/${sid}`);
  u.write(Buffer.concat([header, payload]));
  const { status, body } = await g.resp;
  assert.strictEqual(status, 200);
  const col = collector(); body.on('data', (d) => col.push(d));
  const head = await col.take(2); assert.deepStrictEqual([...head], [0, 0]);
  const data = await col.take(expectLen);
  u.end(); g.abort(); c.close();
  return data;
}

function udpFrame(b) { const h = Buffer.alloc(2); h.writeUInt16BE(b.length); return Buffer.concat([h, b]); }

function muxNewTcp(id, port, data) {
  const meta = Buffer.alloc(4 + 1 + 2 + 1 + 4);
  meta.writeUInt16BE(id, 0); meta[2] = 1; meta[3] = 1; meta[4] = 1;
  meta.writeUInt16BE(port, 5); meta[7] = 1; Buffer.from([127, 0, 0, 1]).copy(meta, 8);
  const ml = Buffer.alloc(2); ml.writeUInt16BE(meta.length);
  const dl = Buffer.alloc(2); dl.writeUInt16BE(data.length);
  return Buffer.concat([ml, meta, dl, data]);
}
function muxNewUdp(id, port, data) {
  const f = muxNewTcp(id, port, data); f[2 + 4] = 2; return f;
}

function httpReq(reqPath, opts = {}) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: reqPath,
      method: opts.method || 'GET', headers: opts.headers || {},
    }, (res) => {
      const chunks = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      };
      res.on('data', (c) => chunks.push(c));
      res.on('end', finish);
      res.on('close', finish);
      res.on('error', finish);
    });
    req.on('error', () => resolve({ status: 0, headers: {}, body: Buffer.alloc(0) }));
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

async function main() {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-test-'));
  const tcpEcho = net.createServer((s) => {
    s.on('error', () => {});
    s.pipe(s);
  }).listen(0, '127.0.0.1');
  await new Promise((r) => tcpEcho.once('listening', r));
  const TP = tcpEcho.address().port;
  const udpEcho = dgram.createSocket('udp4');
  udpEcho.on('message', (m, ri) => udpEcho.send(m, ri.port, ri.address));
  await new Promise((r) => udpEcho.bind(0, '127.0.0.1', r));
  const UP = udpEcho.address().port;

  // 创建用于测试边缘同步守护、受阻快速切换 http2、动态指标端口与 SHA256 的假可执行文件
  const fakeEdge = path.join(tmpState, 'fake-edge.js');
  fs.writeFileSync(fakeEdge, `#!/usr/bin/env node
const http = require('http');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('edge-worker version 2099.1.0'); process.exit(0); }
const isAuto = a.includes('auto');
const mi = a.indexOf('--metrics');
if (mi >= 0) {
  const [h, p] = a[mi + 1].split(':');
  http.createServer((q, r) => {
    if (isAuto) { r.statusCode = 503; r.end('unready'); return; }
    r.statusCode = 200;
    if (q.url === '/metrics') {
      r.end('sync_ha_connections 4\\nsync_total_requests 42\\nsync_request_errors 0\\n');
    } else {
      r.end(JSON.stringify({ status: 200, readyConnections: 4 }));
    }
  }).listen(+p, h, () => {
    if (isAuto) {
      console.error('2099-01-01T00:00:00Z ERR Failed to dial edge datagram');
    } else {
      console.error('2099-01-01T00:00:00Z INF Registered connIndex=0 location=lax01');
    }
  });
}
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 10000);
`, { mode: 0o755 });
  const edgeTokenRaw = Buffer.from(JSON.stringify({ a: 'acct', t: '11111111-2222-3333-4444-555555555555', s: 'c2Vj' })).toString('base64');
  // 初始故意指向尚未就绪的路径，验证冷启动阶段同步组件缺失时不会永久放弃，而是自动退避重试自愈
  const delayedEdge = path.join(tmpState, 'delayed-edge.js');

  const bootScript = `
    const { CFG, EDGE } = require(${JSON.stringify(path.resolve(__dirname, '../src/config'))});
    CFG.listen = '127.0.0.1';
    CFG.blockPrivate = false;
    CFG.banMax = 3;
    CFG.stateDir = ${JSON.stringify(tmpState)};
    EDGE.bin = ${JSON.stringify(delayedEdge)};
    require(${JSON.stringify(ENTRY)});
  `;
  const srv = spawn(process.execPath, ['-e', bootScript], {
    env: {
      ...process.env,
      PORT: String(PORT),
      UUID,
      TOKEN: edgeTokenRaw,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  srv.stdout.on('data', (d) => { out += d; });
  srv.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 50 && !out.includes('已启动'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(out.includes('已启动'), 'server did not start: ' + out);
  for (let i = 0; i < 20 && !out.includes('将在 2s 后自动重试'); i++) await new Promise((r) => setTimeout(r, 50));
  fs.copyFileSync(fakeEdge, delayedEdge);
  fs.chmodSync(delayedEdge, 0o755);

  const results = [];
  const run = async (name, fn) => {
    try { await fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message]); }
  };

  await run('unit: isPrivateIP, encodeAddrPort, extractToken & fileSha256', async () => {
    assert.strictEqual(isPrivateIP('127.0.0.1'), true);
    assert.strictEqual(isPrivateIP('10.0.0.1'), true);
    assert.strictEqual(isPrivateIP('198.18.0.1'), true);
    assert.strictEqual(isPrivateIP('192.0.0.1'), true);
    assert.strictEqual(isPrivateIP('224.0.0.1'), true);
    assert.strictEqual(isPrivateIP('239.255.255.250'), true);
    assert.strictEqual(isPrivateIP('240.0.0.1'), true);
    assert.strictEqual(isPrivateIP('::ffff:239.255.255.250'), true);
    assert.strictEqual(isPrivateIP('::1'), true);
    assert.strictEqual(isPrivateIP('::ffff:127.0.0.1'), true);
    assert.strictEqual(isPrivateIP('::ffff:7f00:1'), true);
    assert.strictEqual(isPrivateIP('64:ff9b::a00:1'), true);
    assert.strictEqual(isPrivateIP('64:ff9b:1::1'), true);
    assert.strictEqual(isPrivateIP('::127.0.0.1'), true);
    assert.strictEqual(isPrivateIP('::ffff:0:127.0.0.1'), true);
    assert.strictEqual(isPrivateIP('2001:0:4136:e378:8000:63bf:3fff:fdd2'), true);
    assert.strictEqual(isPrivateIP('100::1'), true);
    assert.strictEqual(isPrivateIP('2002:c0a8:101::1'), true);
    assert.strictEqual(isPrivateIP('fd12:3456::1'), true);
    assert.strictEqual(isPrivateIP('8.8.8.8'), false);
    assert.strictEqual(isPrivateIP('2606:4700:4700::1111'), false);
    const enc = encodeAddrPort('2001:db8::1', 443);
    const dec = parseAddrPort(enc, 0);
    assert.strictEqual(dec.port, 443);
    assert.strictEqual(dec.host, '2001:db8:0:0:0:0:0:1');
    const fqdnDec = parseAddrPort(encodeAddrPort('example.com.', 443), 0);
    assert.strictEqual(fqdnDec.host, 'example.com');
    const badDomDec = parseAddrPort(encodeAddrPort('bad domain/path', 443), 0);
    assert.strictEqual(badDomDec.error, 'invalid domain');
    const tok = extractToken(`service install ${edgeTokenRaw}`);
    assert.strictEqual(tok.nodeId, '11111111-2222-3333-4444-555555555555');
    const sha = await fileSha256(fakeEdge);
    assert.strictEqual(sha.length, 64);

    // 验证零拷贝 ChunkList 跨块预览、读取与消费
    const cl = new ChunkList();
    cl.push(Buffer.from([0x01, 0x02]));
    cl.push(Buffer.from([0x03, 0x04, 0x05]));
    assert.strictEqual(cl.length, 5);
    assert.strictEqual(cl.readUInt16BE(1), 0x0203);
    assert.deepStrictEqual(cl.peek(4), Buffer.from([0x01, 0x02, 0x03, 0x04]));
    cl.consume(2);
    assert.deepStrictEqual(cl.take(2), Buffer.from([0x03, 0x04]));
    assert.strictEqual(cl.length, 1);
    const clBig = new ChunkList();
    for (let i = 0; i < 40; i++) clBig.push(Buffer.from([i, i + 1]));
    clBig.consume(70);
    assert.strictEqual(clBig.length, 10);
    assert.strictEqual(clBig.take(2)[0], 35);

    // 验证超 64KB 指标文本流式无截断提取 (probeMetricsStream) 与出站半开连接即时中止 (connectTcp cancel)
    const bigMetricsSrv = http.createServer((q, r) => {
      r.writeHead(200, { 'Content-Type': 'text/plain' });
      const padLine = 'rpc_client_latency_bucket{le="0.5"} 1024\n';
      for (let i = 0; i < 2200; i++) r.write(padLine); // >85KB 前置指标行
      r.end('sync_ha_connections 4\nsync_total_requests 128\nsync_request_errors 2\n');
    });
    await new Promise((r) => bigMetricsSrv.listen(0, '127.0.0.1', r));
    const parsedBigMetrics = await probeMetricsStream(bigMetricsSrv.address().port);
    bigMetricsSrv.close();
    assert.strictEqual(parsedBigMetrics.ok, true);
    assert.strictEqual(parsedBigMetrics.ha, 4);
    assert.strictEqual(parsedBigMetrics.reqs, 128);
    assert.strictEqual(parsedBigMetrics.errs, 2);

    const prevBlockPriv = CFG.blockPrivate;
    CFG.blockPrivate = false;
    try {
      let cancelHook = null;
      // 192.0.2.1 (TEST-NET-1) 模拟慢速未完成握手，验证调用取消钩子后毫秒级立即释放并返回
      const cancelT0 = Date.now();
      const pendingConn = connectTcp('192.0.2.1', 65530, (fn) => { cancelHook = fn; });
      if (cancelHook) cancelHook();
      await assert.rejects(() => pendingConn, /connect aborted/);
      assert.ok(Date.now() - cancelT0 < 500);
    } finally {
      CFG.blockPrivate = prevBlockPriv;
    }

    // 验证默认开启 SSRF 防护（CFG.blockPrivate === true）时主动拦截私网连接与解析，同时兼容混合解析（过滤私网保留公网 IP）
    assert.strictEqual(CFG.blockPrivate, true);
    assert.deepStrictEqual(checkConfig(), []);
    await assert.rejects(() => connectTcp('127.0.0.1', TP), /blocked private address/);
    await assert.rejects(() => resolveHost('169.254.169.254'), /blocked private address/);
    await assert.rejects(() => connectTcp('8.8.8.8', 25), /blocked dangerous outbound port 25/);
    await assert.rejects(() => connectTcp('8.8.8.8', 465), /blocked dangerous outbound port 465/);
    await assert.rejects(() => connectTcp('8.8.8.8', 6881), /blocked dangerous outbound port 6881/);
    await assert.rejects(() => connectTcp('8.8.8.8', 0), /blocked dangerous outbound port 0/);
    assert.strictEqual(isBlockedOutboundPort(443, false), false);
    assert.strictEqual(isBlockedOutboundPort(443, true), false);
    assert.strictEqual(isBlockedOutboundPort(587, false), true);
    assert.strictEqual(isBlockedOutboundPort(3333, false), true);
    assert.strictEqual(isBlockedOutboundPort(14444, false), true);
    assert.strictEqual(isBlockedOutboundPort(1900, false), false);
    assert.strictEqual(isBlockedOutboundPort(1900, true), true);
    assert.strictEqual(isBlockedOutboundPort(11211, true), true);
    const tmpUdp = new DatagramRelay(() => {});
    await assert.rejects(() => tmpUdp.send('8.8.8.8', 1900, Buffer.from('ssdp')), /blocked dangerous outbound port 1900/);
    await assert.rejects(() => tmpUdp.send('8.8.8.8', 0, Buffer.from('zero')), /blocked dangerous outbound port 0/);
    tmpUdp.close();

    // 验证 IP 脱敏、令牌日志擦除与慢速上传超时保护 (readBody 408)
    assert.strictEqual(maskIp('203.0.113.42'), '203.0.113.*');
    assert.strictEqual(maskIp('::ffff:203.0.113.42'), '203.0.113.*');
    assert.strictEqual(maskIp('2001:db8:abcd:1234::1'), '2001:db8:abcd::*');
    assert.strictEqual(redactTokenText(`err token=${edgeTokenRaw} failed`), 'err token=[REDACTED] failed');
    const slowStream = new PassThrough();
    slowStream.write(Buffer.from('partial'));
    await assert.rejects(
      () => readBody(slowStream, 1024, 40),
      (err) => err && err.status === 408 && /timeout/.test(err.message)
    );
    slowStream.destroy();
    const dohLocal = await queryDohMulti('localhost');
    assert.ok(dohLocal.some((a) => a.address === '127.0.0.1'));
    const dohHealth = getDohHealth();
    assert.strictEqual(typeof dohHealth.consecutiveFails, 'number');
    assert.strictEqual(typeof dohHealth.bypassed, 'boolean');
    dnsCache.set('mixed.example.test', {
      exp: Date.now() + 60000,
      staleExp: Date.now() + 300000,
      rawList: [{ address: '127.0.0.1', family: 4 }, { address: '93.184.216.34', family: 4 }],
      fastIp: '',
      refreshing: false,
    });
    const resolvedMixed = await resolveHost('mixed.example.test');
    assert.strictEqual(resolvedMixed.address, '93.184.216.34');
    dnsCache.delete('mixed.example.test');

    // 验证 Stale-While-Revalidate (SWR) DNS 缓存池命中与优选 IP 排序
    const dnsRes1 = await lookupAll('localhost');
    assert.ok(Array.isArray(dnsRes1) && dnsRes1.length >= 1);
    const cachedEntry = dnsCache.get('localhost');
    assert.ok(cachedEntry && Array.isArray(cachedEntry.rawList));
    cachedEntry.exp = Date.now() - 1000; // 模拟软 TTL 过期但仍在宽限期内
    const dnsRes2 = await lookupAll('localhost');
    assert.ok(Array.isArray(dnsRes2) && dnsRes2.length >= 1);

    // 验证 Header / Cookie 分片载荷提取 (X-Data-0 / X-Data_0) 与多位置元数据提取
    const pBuf = Buffer.from('hello-cf-edge-payload');
    const b64 = pBuf.toString('base64url');
    const extracted = extractHeaderPayload({ headers: { 'x-data-0': b64.slice(0, 8), 'x-data-1': b64.slice(8) } });
    assert.ok(extracted && extracted.equals(pBuf));
    const meta = extractMeta({ headers: { cookie: 'x_session=sid123; x_seq=7' } }, '', '');
    assert.strictEqual(meta.session, 'sid123');
    assert.strictEqual(meta.seq, '7');

    // 验证 PaaS 小内存紧凑档与 VPS 标准档自适应配额计算 (computeMemoryProfile)
    const compactProf = computeMemoryProfile(256);
    assert.strictEqual(compactProf.isCompact, true);
    assert.strictEqual(compactProf.maxOutboundFds, 768);
    assert.strictEqual(compactProf.h2MaxSessionMemory, 64);
    assert.strictEqual(compactProf.maxMux, 64);
    assert.strictEqual(compactProf.maxMuxQueueBytes, 128 * 1024);
    assert.ok(compactProf.maxRssMB <= 190 && compactProf.maxTotalBufferBytes <= 64 * 1024 * 1024);
    const stdProf = computeMemoryProfile(4096);
    assert.strictEqual(stdProf.isCompact, false);
    assert.strictEqual(stdProf.maxOutboundFds, 8192);
    assert.strictEqual(stdProf.h2MaxSessionMemory, 256);

    // 验证全局出站句柄上限保护 (maxOutboundFds) 与关闭后精确归零
    const prevMaxFds = CFG.maxOutboundFds;
    const prevPriv2 = CFG.blockPrivate;
    CFG.maxOutboundFds = 0;
    CFG.blockPrivate = false;
    try {
      await assert.rejects(() => connectTcp('127.0.0.1', TP), /outbound fd limit reached/);
      const limitedUdp = new DatagramRelay(() => {});
      assert.throws(() => limitedUdp._sock(4), /outbound fd limit reached/);
    } finally {
      CFG.maxOutboundFds = prevMaxFds;
      CFG.blockPrivate = prevPriv2;
    }
    assert.strictEqual(getActiveOutboundFds(), 0);
    assert.strictEqual(normalizeIp('::ffff:203.0.113.5'), '203.0.113.5');
    assert.strictEqual(normalizeIp('2001:DB8::1'), '2001:db8::1');
    const prevBanMax = CFG.banMax;
    CFG.banMax = 3;
    try {
      noteAuthFail('::ffff:203.0.113.77');
      noteAuthFail('203.0.113.77');
      noteAuthFail('203.0.113.77');
      assert.strictEqual(isBanned('203.0.113.77'), true);
      assert.strictEqual(isBanned('::ffff:203.0.113.77'), true);
    } finally {
      CFG.banMax = prevBanMax;
      authFails.delete('203.0.113.77');
    }
    assert.strictEqual(stdProf.maxMux, 256);
    assert.strictEqual(stdProf.maxMuxQueueBytes, 512 * 1024);
    assert.strictEqual(stdProf.maxRssMB, 768);
    assert.ok(compactProf.hardRssMB > compactProf.maxRssMB && compactProf.hardRssMB <= 230);
    assert.strictEqual(compactProf.maxChannelBytesPerSec, 25 * 1024 * 1024);
    assert.strictEqual(stdProf.maxChannelBytesPerSec, 0);
    const tb = new TokenBucket(100000, 65536);
    assert.strictEqual(tb.consume(32768), 0);
    assert.ok(tb.consume(100000) > 0);
    assert.ok(bgTimers instanceof Set && bgTimers.size >= 6);
    assert.strictEqual(detectOriginPortMismatch('INF Updated config="{\\"ingress\\":[{\\"service\\":\\"http://localhost:8080\\"}]}"', 10000, 43123), 8080);
    assert.strictEqual(detectOriginPortMismatch('INF Updated config="{\\"ingress\\":[{\\"service\\":\\"http://127.0.0.1:10000\\"}]}"', 10000, 43123), null);

    // 验证 Base64URL 编码格式的扩展令牌兼容提取
    const b64UrlTok = Buffer.from(JSON.stringify({ a: 'acct', t: 'aaaa-bbbb-cccc', s: 'sec+/' })).toString('base64url');
    assert.strictEqual(extractToken(b64UrlTok).nodeId, 'aaaa-bbbb-cccc');
  });

  await run('unit: security IP auto-banning & private IP exemption', async () => {
    const pubIp = '198.51.100.77';
    for (let i = 0; i < 12; i++) noteAuthFail(pubIp);
    assert.strictEqual(isBanned(pubIp), true);
    authFails.delete(pubIp);
    for (let i = 0; i < 12; i++) noteAuthFail('127.0.0.1');
    assert.strictEqual(isBanned('127.0.0.1'), false);

    // 验证单条非法通道在帧头解析 + _fail + 关闭回调全生命周期内幂等计次（严格 +1，不重复累加）
    const onceIp = '198.51.100.78';
    authFails.delete(onceIp);
    const dummyDown = { write: () => true, end: () => {}, destroy: () => {}, waitDrain: async () => {}, closed: () => false };
    const badCh = new Channel(dummyDown, 'unit-idempotent-fail', onceIp);
    await badCh.push(frameHeader(1, '8.8.8.8', 443, crypto.randomUUID()));
    badCh.noteFailOnce();
    badCh.destroy(false);
    assert.strictEqual(authFails.get(onceIp).n, 1);
    authFails.delete(onceIp);
    assert.ok(unauthGetByIp instanceof Map);

    // 验证高熵 SID_RE 正则：放行标准 UUID 与十六进制/含数字会话 ID，拦截英文词典探测路径
    assert.strictEqual(SID_RE.test(crypto.randomUUID()), true);
    assert.strictEqual(SID_RE.test('abcdefabcdefabcd'), true);
    assert.strictEqual(SID_RE.test('sess_2099_token_abcd'), true);
    for (const dictWord of ['configurations', 'achievements', 'documentation', 'health_status', 'administrators']) {
      assert.strictEqual(SID_RE.test(dictWord), false, `expected SID_RE to reject dictionary word ${dictWord}`);
    }

    // 验证 RFC 7239 右端非私网优先 X-Forwarded-For 提取，以及自建网关下抵御伪造 CF-Connecting-IP 头欺骗
    const fakeReq = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'cf-connecting-ip': '8.8.8.8',
        'cf-ray': '1234567890abcdef-LAX',
        'x-real-ip': '198.51.100.1',
        'x-forwarded-for': '8.8.8.8, 198.51.100.2, 203.0.113.55, 10.0.0.2',
      },
    };
    assert.strictEqual(clientIp(fakeReq), '203.0.113.55');
    assert.strictEqual(isTrustedEdgeRelayIp('172.68.10.25'), true);
    assert.strictEqual(isTrustedEdgeRelayIp('2606:4700::1111'), true);
    assert.strictEqual(isTrustedEdgeRelayIp('203.0.113.55'), false);
    const trustedEdgeHopReq = {
      socket: { remoteAddress: '10.0.0.9' },
      headers: {
        'cf-connecting-ip': '198.51.100.88',
        'cf-ray': '8f1a2b3c4d5e6f70-SJC',
        'x-forwarded-for': '198.51.100.88, 172.68.10.25',
      },
    };
    assert.strictEqual(clientIp(trustedEdgeHopReq), '198.51.100.88');

    // 验证 DNS 缓存大小写与尾点归一化命中，以及保守档 JSON 结构化派生
    const upperLookup = await lookupAll('LOCALHOST.');
    assert.ok(Array.isArray(upperLookup) && upperLookup.length >= 1 && dnsCache.has('localhost'));
    const derivedExtra = JSON.parse(deriveConservativeUriExtra(stageToken('uriExtraJson')));
    assert.strictEqual(derivedExtra.scMinPostsIntervalMs, 30);
    assert.ok(JSON.stringify(derivedExtra).includes('"2-4"'));

    // 验证严格填充令牌格式校验：拒绝极短或非标准 ?x_padding=1 探测，仅放行合规填充长度
    assert.strictEqual(hasClientPadding({ headers: {} }), false);
    assert.strictEqual(hasClientPadding({ url: '/api/v1/sid?x_padding=1', headers: {} }), false);
    assert.strictEqual(hasClientPadding({ url: '/api/v1/sid?x_padding=XXXX', headers: {} }), false);
    const validPad = 'X'.repeat(64);
    assert.strictEqual(hasClientPadding({ headers: { referer: `https://example.com/api/v1/?x_padding=${validPad}` } }), true);
    assert.strictEqual(hasClientPadding({ url: `/api/v1/sid?x_padding=${validPad}`, headers: {} }), true);

    // 验证 makeDown 在 end() 后立即冻结写入，绝不向已发送 END_STREAM 的流追加任何微任务尾帧
    const written = [];
    let ended = false;
    const mockRes = {
      destroyed: false,
      writableEnded: false,
      headersSent: true,
      on() {},
      once() {},
      write(chunk) {
        if (ended) throw new Error('write after end');
        written.push(chunk.toString());
        return true;
      },
      end() {
        ended = true;
        this.writableEnded = true;
      },
      destroy() {
        this.destroyed = true;
      },
    };
    const down = makeDown(mockRes);
    assert.strictEqual(down.write(Buffer.from('ok')), true);
    down.end();
    assert.strictEqual(down.write(Buffer.from('late')), false);
    await new Promise((r) => queueMicrotask(r));
    assert.deepStrictEqual(written, ['ok']);
    assert.strictEqual(ended, true);

    // 验证 makeDown.destroy() 在已发送响应头且传输层仍可写时优先干净 res.end() 而非直接硬重置 RST
    let cleanEnded = false;
    let hardDestroyed = false;
    const mockGraceRes = {
      destroyed: false,
      writableEnded: false,
      headersSent: true,
      socket: { destroyed: false, writable: true, destroy() { hardDestroyed = true; } },
      on() {},
      once(ev, fn) { if (ev === 'finish') this._onFinish = fn; },
      end() {
        cleanEnded = true;
        this.writableEnded = true;
        if (this._onFinish) this._onFinish();
      },
      destroy() { hardDestroyed = true; },
    };
    makeDown(mockGraceRes).destroy();
    assert.strictEqual(cleanEnded, true);
    assert.strictEqual(hardDestroyed, false);

    // 验证 Channel.endUplink() 对 stream 模式半关闭连接挂载 30s 保护定时器并在销毁时精确清理
    let remoteEnded = false;
    const halfCh = new Channel({ write: () => true, end: () => {}, destroy: () => {} }, 'unit-half-close', '');
    halfCh.state = 'stream';
    halfCh.remote = { destroyed: false, end() { remoteEnded = true; }, destroy() { this.destroyed = true; } };
    halfCh.endUplink();
    assert.strictEqual(remoteEnded, true);
    assert.ok(halfCh.uplinkGraceTimer !== null);
    halfCh.destroy(false);
    assert.strictEqual(halfCh.dead, true);

    // 验证 LOG 环境变量解析（debug / error / 非法值回退 info）
    const checkLogCfg = (val) => {
      const out = require('child_process').execFileSync(
        process.execPath,
        ['-e', "process.stdout.write(require('./src/config').CFG.logLevel)"],
        { cwd: path.resolve(__dirname, '..'), env: { ...process.env, LOG: val } }
      );
      return out.toString('utf8');
    };
    assert.strictEqual(checkLogCfg('debug'), 'debug');
    assert.strictEqual(checkLogCfg('ERROR'), 'error');
    assert.strictEqual(checkLogCfg('verbose'), 'info');
  });

  const big = crypto.randomBytes(300 * 1024);
  let closedSid = null;
  for (const h2 of [false, true]) {
    const tag = h2 ? 'h2c' : 'h1';
    await run(`${tag} stream-one TCP (coalesced header+300KB)`, async () => {
      const d = await streamOne(h2, frameHeader(1, '127.0.0.1', TP), big, big.length);
      assert.ok(d.equals(big));
    });
    await run(`${tag} packet-up TCP (out-of-order)`, async () => {
      const chunks = [crypto.randomBytes(1000), crypto.randomBytes(5000), crypto.randomBytes(20000)];
      const all = Buffer.concat(chunks);
      const { data, sid } = await packetUp(h2, frameHeader(1, '127.0.0.1', TP), chunks, all.length);
      closedSid = sid;
      assert.ok(data.equals(all));
    });
    await run(`${tag} stream-up TCP (coalesced header+300KB)`, async () => {
      const d = await streamUp(h2, frameHeader(1, '127.0.0.1', TP), big, big.length);
      assert.ok(d.equals(big));
    });
    await run(`${tag} stream-one UDP`, async () => {
      const p = crypto.randomBytes(500);
      const d = await streamOne(h2, frameHeader(2, '127.0.0.1', UP), udpFrame(p), p.length + 2);
      assert.ok(d.subarray(2).equals(p));
    });
    await run(`${tag} stream-one Mux TCP+UDP`, async () => {
      const p1 = Buffer.from('hello-mux-tcp'), p2 = Buffer.from('hello-mux-udp');
      const req = Buffer.concat([muxNewTcp(1, TP, p1), muxNewUdp(2, UP, p2)]);
      const c = makeClient(h2);
      const r = c.request('POST', PATHP + '/');
      r.write(Buffer.concat([frameHeader(3), req]));
      const { body } = await r.resp;
      const col = collector(); body.on('data', (d) => col.push(d));
      await col.take(2);
      const got = {};
      for (let k = 0; k < 2; k++) {
        const ml = (await col.take(2)).readUInt16BE(0);
        const meta = await col.take(ml);
        const id = meta.readUInt16BE(0);
        let data = null;
        if (meta[3] & 1) { const dl = (await col.take(2)).readUInt16BE(0); data = await col.take(dl); }
        got[id] = data.toString();
      }
      r.end(); c.close();
      assert.strictEqual(got[1], 'hello-mux-tcp');
      assert.strictEqual(got[2], 'hello-mux-udp');
    });
  }

  await run('session tombstone (410 Gone) & seq gap protection', async () => {
    await new Promise((r) => setTimeout(r, 80));
    const tomb = await httpReq(`${PATHP}/${closedSid}/0`, { method: 'POST', body: Buffer.from('late') });
    assert.strictEqual(tomb.status, 410);
    const newSid = crypto.randomUUID();
    const farSeq = await httpReq(`${PATHP}/${newSid}/999999`, { method: 'POST', body: Buffer.from('far') });
    assert.strictEqual(farSeq.status, 500);

    // 验证乱序空洞超时快速熔断 (seqGapStallMs)
    const origStall = CFG.seqGapStallMs;
    CFG.seqGapStallMs = 60;
    try {
      const stallSession = new Session('stall-test-sid');
      let rejectedErr = null;
      const p1 = stallSession.push(1, Buffer.from('out-of-order-frame')).catch((e) => { rejectedErr = e; });
      await new Promise((r) => setTimeout(r, 110));
      await p1;
      assert.strictEqual(stallSession.closed, true);
      assert.ok(rejectedErr && /session closed/.test(rejectedErr.message));
      assert.strictEqual(getTotalReserved(), 0);
      assert.strictEqual(globalCapWaiters.size, 0);
    } finally {
      CFG.seqGapStallMs = origStall;
    }

    // 验证流控等待队列精确清理 (globalCapWaiters Set 零泄漏) 与单字节拆分 h2c Preface 嗅探兼容
    const origPreAuth = CFG.preAuthBufferBytes;
    CFG.preAuthBufferBytes = 64;
    try {
      const capSess = new Session('cap-waiter-sid');
      await capSess.admit(1, 128);
      let capClosedErr = null;
      const blockedAdmit = capSess.admit(2, 128).catch((e) => { capClosedErr = e; });
      await new Promise((r) => setTimeout(r, 20));
      assert.strictEqual(globalCapWaiters.size, 1);
      capSess.close();
      await blockedAdmit;
      assert.ok(capClosedErr && /session closed/.test(capClosedErr.message));
      assert.strictEqual(globalCapWaiters.size, 0);
      assert.strictEqual(getTotalReserved(), 0);
    } finally {
      CFG.preAuthBufferBytes = origPreAuth;
    }

    // 验证无 Content-Length 的 h2c packet-up 分块上行能够正确修正并最终清零配额
    const h2ChunkedSid = crypto.randomUUID();
    const h2Client = makeClient(true);
    const h2Down = h2Client.request('GET', `${PATHP}/${h2ChunkedSid}`);
    const bigChunk = crypto.randomBytes(160 * 1024);
    const h2P0 = h2Client.request('POST', `${PATHP}/${h2ChunkedSid}/0`);
    const h2P1 = h2Client.request('POST', `${PATHP}/${h2ChunkedSid}/1`);
    h2P1.end(bigChunk);
    h2P0.end(frameHeader(1, '127.0.0.1', TP));
    const { status: h2St, body: h2Body } = await h2Down.resp;
    assert.strictEqual(h2St, 200);
    const h2Col = collector(); h2Body.on('data', (d) => h2Col.push(d));
    const h2Head = await h2Col.take(2); assert.deepStrictEqual([...h2Head], [0, 0]);
    const h2Echo = await h2Col.take(bigChunk.length);
    assert.ok(h2Echo.equals(bigChunk));
    await Promise.all([h2P0.resp.then((x) => x.body.resume()), h2P1.resp.then((x) => x.body.resume())]);
    h2Down.abort(); h2Client.close();
    await new Promise((r) => setTimeout(r, 40));
    assert.strictEqual(getTotalReserved(), 0);

    // 验证极端慢速链路下首包逐字节拆分的 h2c 协议嗅探准确性
    const splitH2Status = await new Promise((resolve, reject) => {
      const sess = http2.connect(`http://127.0.0.1:${PORT}`, {
        createConnection: () => {
          const raw = net.connect(PORT, '127.0.0.1');
          const origWrite = raw.write.bind(raw);
          let first = true;
          raw.write = (chunk, enc, cb) => {
            if (first && Buffer.isBuffer(chunk) && chunk.length >= 4) {
              first = false;
              origWrite(chunk.subarray(0, 2));
              setTimeout(() => origWrite(chunk.subarray(2), enc, cb), 15);
              return true;
            }
            return origWrite(chunk, enc, cb);
          };
          return raw;
        },
      });
      sess.on('error', reject);
      const req = sess.request({ ':method': 'GET', ':path': '/healthz' });
      req.on('response', (h) => {
        req.resume();
        sess.close();
        resolve(h[':status']);
      });
      req.end();
    });
    assert.strictEqual(splitH2Status, 200);

    // 验证同一公网 IP 并发保持 18 条已鉴权 packet-up 长连接（超过未鉴权槽位上限 16）时，握手即释放未鉴权槽位、绝不误封自身 IP
    const sharedUserIp = '198.51.100.200';
    const sharedH2 = makeClient(true);
    const openDowns = [];
    const runAuthBatch = async (count, offset) => {
      const batch = [];
      for (let idx = 0; idx < count; idx++) {
        const sid = crypto.randomUUID();
        const payload = Buffer.from(`concurrent-same-ip-${offset + idx}`);
        const down = sharedH2.request('GET', `${PATHP}/${sid}`, { 'cf-connecting-ip': sharedUserIp });
        openDowns.push(down);
        batch.push((async () => {
          const { status, body } = await down.resp;
          assert.strictEqual(status, 200);
          const col = collector();
          body.on('data', (d) => col.push(d));
          const up = sharedH2.request('POST', `${PATHP}/${sid}/0`, { 'cf-connecting-ip': sharedUserIp });
          up.end(Buffer.concat([frameHeader(1, '127.0.0.1', TP), payload]));
          const upRes = await up.resp;
          upRes.body.resume();
          assert.strictEqual(upRes.status, 200);
          const head = await col.take(2);
          assert.deepStrictEqual([...head], [0, 0]);
          const echoed = await col.take(payload.length);
          assert.ok(echoed.equals(payload));
        })());
      }
      await Promise.all(batch);
    };
    await runAuthBatch(8, 0);
    await runAuthBatch(10, 8);
    assert.strictEqual(openDowns.length, 18);
    const profileWhileOpen = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { Host: 'example.com', 'CF-Connecting-IP': sharedUserIp, 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(profileWhileOpen.status, 200);
    for (const d of openDowns) d.abort();
    sharedH2.close();

    // 验证单通道 16 路并发 Mux 子流突发回显，且下行流等待队列不触发 MaxListenersExceededWarning
    const muxBurstCount = 16;
    const muxFrames = [];
    for (let id = 1; id <= muxBurstCount; id++) {
      muxFrames.push(muxNewTcp(id, TP, Buffer.from(`mux-burst-sub-${id}`)));
    }
    const burstClient = makeClient(false);
    const burstReq = burstClient.request('POST', PATHP + '/');
    burstReq.write(Buffer.concat([frameHeader(3), ...muxFrames]));
    const { body: burstBody } = await burstReq.resp;
    const burstCol = collector();
    burstBody.on('data', (d) => burstCol.push(d));
    await burstCol.take(2);
    const burstGot = new Map();
    while (burstGot.size < muxBurstCount) {
      const ml = (await burstCol.take(2)).readUInt16BE(0);
      const meta = await burstCol.take(ml);
      const subId = meta.readUInt16BE(0);
      if (meta[3] & 1) {
        const dl = (await burstCol.take(2)).readUInt16BE(0);
        const subData = await burstCol.take(dl);
        burstGot.set(subId, (burstGot.get(subId) || '') + subData.toString());
      }
    }
    burstReq.end();
    burstClient.close();
    for (let id = 1; id <= muxBurstCount; id++) {
      assert.strictEqual(burstGot.get(id), `mux-burst-sub-${id}`);
    }
    assert.strictEqual(out.includes('MaxListenersExceededWarning'), false);
  });

  await run('static cache: Gzip + ETag + 304 + CSP', async () => {
    const r1 = await httpReq('/', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.strictEqual(r1.status, 200);
    assert.strictEqual(r1.headers['content-encoding'], 'gzip');
    assert.ok(r1.headers.etag);
    assert.ok(r1.headers['content-security-policy'] && r1.headers['content-security-policy'].includes("frame-ancestors 'none'"));
    assert.strictEqual(r1.headers['referrer-policy'], 'no-referrer');
    assert.strictEqual(r1.headers['x-frame-options'], 'DENY');
    assert.strictEqual(r1.headers['cross-origin-opener-policy'], 'same-origin');
    assert.ok(r1.headers['permissions-policy'] && r1.headers['permissions-policy'].includes('camera=()'));
    const html = zlib.gunzipSync(r1.body).toString('utf8');
    assert.ok(html.includes('NEON PIXEL') && /<meta name="(revision|release|version|asset-id)" content="[0-9a-f]{8}">/.test(html));
    assert.ok(['revision', 'release', 'version', 'asset-id'].includes(POLY_META_NAME));
    assert.ok(html.includes('data-game="tetris"') && html.includes('data-game="pacman"'));
    const r2 = await httpReq('/', { headers: { 'If-None-Match': r1.headers.etag } });
    assert.strictEqual(r2.status, 304);
    assert.strictEqual(r2.body.length, 0);

    const rob = await httpReq('/robots.txt');
    assert.strictEqual(rob.status, 200);
    assert.strictEqual(rob.body.toString('utf8').includes('/__stats/'), false);
    assert.ok(rob.body.toString('utf8').includes('Disallow: /api/'));

    const sw = await httpReq('/sw.js');
    assert.strictEqual(sw.status, 200);
    assert.strictEqual(sw.headers['service-worker-allowed'], '/');
    assert.strictEqual(sw.headers['cache-control'], 'no-cache');
    assert.ok(sw.body.toString('utf8').includes('STATIC_ASSETS'));
    assert.match(sw.body.toString('utf8'), /\/\* @rev [0-9a-f]{8} \*\//);

    const css = await httpReq('/style.css');
    assert.strictEqual(css.status, 200);
    assert.match(css.body.toString('utf8'), /\/\* @rev [0-9a-f]{8} \*\//);
  });

  await run('arcade API: SSE events stream + sequenced telemetry packets + leaderboard + rate limit', async () => {
    const st = await httpReq(`${PATHP}/state`);
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.headers['x-padding'], undefined);
    const pulseObj = JSON.parse(st.body.toString('utf8'));
    assert.ok(
      pulseObj.pulse &&
      pulseObj.leaderboard &&
      Array.isArray(pulseObj.leaderboard.invaders) &&
      Array.isArray(pulseObj.leaderboard.runner) &&
      Array.isArray(pulseObj.leaderboard.tetris) &&
      Array.isArray(pulseObj.leaderboard.pacman)
    );
    assert.ok(typeof pulseObj.pulse.stageSeed === 'number' && Array.isArray(pulseObj.pulse.lanes));
    // 验证公开状态接口与底层传输流量/边缘连接状态物理脱钩（无 WARP-LOCKED 状态词，且不反射前面 >1MB 测试流量）
    assert.notStrictEqual(pulseObj.pulse.phase, 'WARP-LOCKED');
    assert.ok(pulseObj.pulse.flux < 50000);

    // 测试 /api/v1/events SSE 下行流（公开街机接口不暴露 X-Padding 或二进制流头）
    const sseFirstChunk = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: PORT, path: '/api/v1/events' }, (res) => {
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.headers['content-type'], 'text/event-stream');
        assert.strictEqual(res.headers['x-padding'], undefined);
        assert.strictEqual(res.headers['content-disposition'], undefined);
        res.once('data', (chunk) => {
          req.destroy();
          resolve(chunk.toString('utf8'));
        });
      });
      req.on('error', reject);
    });
    assert.ok(sseFirstChunk.startsWith('data: {') && sseFirstChunk.includes('"pulse"'));

    // 测试 /api/v1/telemetry/<sid>/<seq> 序列化帧上报（JSON 超 4KB 返回 413）与二进制帧同路复用（非法凭证首 17 字节即刻 404）
    const telResp = await httpReq('/api/v1/telemetry/client01/0', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ t: Date.now(), g: 'snake', e: 'food' })),
    });
    assert.strictEqual(telResp.status, 200);
    assert.strictEqual(telResp.headers['x-padding'], undefined);
    const telTooBig = await httpReq('/api/v1/telemetry/client01/1', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from(JSON.stringify({ t: Date.now(), g: 'snake', pad: 'a'.repeat(5000) })),
    });
    assert.strictEqual(telTooBig.status, 413);
    const telBadAuth = await httpReq(`/api/v1/telemetry/${crypto.randomUUID()}/0`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.221' },
      body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
    });
    assert.strictEqual(telBadAuth.status, 404);
    assert.strictEqual(telBadAuth.headers['x-padding'], undefined);

    const muxSid = crypto.randomUUID();
    const muxClient = makeClient(false);
    const muxDown = muxClient.request('GET', `/api/v1/telemetry/${muxSid}`);
    const muxEchoPayload = Buffer.from('multiplexed-telemetry-stream');
    const muxUp = muxClient.request('POST', `/api/v1/telemetry/${muxSid}/0`, {
      'content-length': frameHeader(1, '127.0.0.1', TP).length + muxEchoPayload.length,
    });
    muxUp.end(Buffer.concat([frameHeader(1, '127.0.0.1', TP), muxEchoPayload]));
    const { status: muxSt, body: muxBody } = await muxDown.resp;
    assert.strictEqual(muxSt, 200);
    const muxCol = collector();
    muxBody.on('data', (d) => muxCol.push(d));
    const muxHead = await muxCol.take(2);
    assert.deepStrictEqual([...muxHead], [0, 0]);
    const muxData = await muxCol.take(muxEchoPayload.length);
    assert.ok(muxData.equals(muxEchoPayload));
    muxDown.abort();
    muxClient.close();

    // 测试 /api/v1/telemetry 单流复用 (stream-one via req._preReadStream)
    for (const useH2 of [false, true]) {
      const cTel = makeClient(useH2);
      const telPayload = Buffer.from(`telemetry-stream-one-${useH2}`);
      const rTel = cTel.request('POST', '/api/v1/telemetry');
      rTel.write(Buffer.concat([frameHeader(1, '127.0.0.1', TP), telPayload]));
      const telRes = await rTel.resp;
      assert.strictEqual(telRes.status, 200);
      const telCol = collector();
      telRes.body.on('data', (d) => telCol.push(d));
      const telHead = await telCol.take(2);
      assert.deepStrictEqual([...telHead], [0, 0]);
      const telEcho = await telCol.take(telPayload.length);
      assert.ok(telEcho.equals(telPayload));
      rTel.end(); rTel.abort(); cTel.close();
    }

    for (let i = 1; i <= 5; i++) {
      const sr = await httpReq('/api/v1/score', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game: 'snake', name: 'TEST', score: 500 + i }),
      });
      assert.strictEqual(sr.status, 200);
    }
    const limited = await httpReq('/api/v1/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game: 'snake', name: 'TEST', score: 999 }),
    });
    assert.strictEqual(limited.status, 429);

    // 验证幽灵高分回放列表查询与详情获取 (GET /api/v1/replays & GET /api/v1/replays/<id>)
    const repList = await httpReq('/api/v1/replays');
    assert.strictEqual(repList.status, 200);
    const repListObj = JSON.parse(repList.body.toString('utf8'));
    assert.ok(repListObj.ok && Array.isArray(repListObj.replays) && repListObj.replays.length >= 6);

    const demoRep = await httpReq('/api/v1/replays/demo-runner-01');
    assert.strictEqual(demoRep.status, 200);
    const demoRepObj = JSON.parse(demoRep.body.toString('utf8'));
    assert.ok(demoRepObj.ok && demoRepObj.replay && demoRepObj.replay.game === 'runner' && demoRepObj.replay.name === 'SYN');
    assert.ok(Array.isArray(demoRepObj.replay.actions) && demoRepObj.replay.actions.length >= 5);

    for (const [repId, gameKey] of [['demo-tetris-01', 'tetris'], ['demo-pacman-01', 'pacman']]) {
      const rDemo = await httpReq(`/api/v1/replays/${repId}`);
      assert.strictEqual(rDemo.status, 200);
      const rDemoObj = JSON.parse(rDemo.body.toString('utf8'));
      assert.ok(rDemoObj.ok && rDemoObj.replay && rDemoObj.replay.game === gameKey);
      const srNew = await httpReq('/api/v1/score', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.150' },
        body: JSON.stringify({ game: gameKey, name: 'ARC', score: 1750 }),
      });
      assert.strictEqual(srNew.status, 200);
    }

    const rep404 = await httpReq('/api/v1/replays/non-existent-rep');
    assert.strictEqual(rep404.status, 404);

    // 验证实时街机在线电台流广播 (GET & HEAD /api/v1/radio/stream)
    const radioHead = await httpReq('/api/v1/radio/stream', { method: 'HEAD' });
    assert.strictEqual(radioHead.status, 200);
    assert.strictEqual(radioHead.headers['content-type'], 'audio/wav');
    assert.match(radioHead.headers['content-disposition'], /^inline; filename="radio-[0-9a-f]{6}\.wav"$/);
    assert.strictEqual(radioHead.headers['accept-ranges'], 'none');

    const radioChunk = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: PORT, path: '/api/v1/radio/stream', method: 'GET' }, (res) => {
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(res.headers['content-type'], 'audio/wav');
        res.once('data', (chunk) => {
          req.destroy();
          resolve(chunk);
        });
      });
      req.end();
    });
    assert.ok(radioChunk.length >= 44);
    assert.strictEqual(radioChunk.subarray(0, 4).toString(), 'RIFF');
    assert.strictEqual(radioChunk.subarray(8, 12).toString(), 'WAVE');
  });

  await run('bad uuid rejected & public IP banned after 3 failures', async () => {
    // 验证主动探测防御：未知子路径立即返回 404 JSON（不挂起 30s、无 x-padding、二次访问不触发 410 墓碑）
    const t0 = Date.now();
    const unk1 = await httpReq('/api/v1/docs');
    const unk2 = await httpReq('/api/v1/docs');
    const unkDict1 = await httpReq('/api/v1/configurations');
    const unkDict2 = await httpReq('/api/v1/achievements');
    assert.ok(Date.now() - t0 < 1000);
    assert.strictEqual(unk1.status, 404);
    assert.strictEqual(unk2.status, 404);
    assert.strictEqual(unkDict1.status, 404);
    assert.strictEqual(unkDict2.status, 404);
    assert.strictEqual(unk1.headers['x-padding'], undefined);
    assert.strictEqual(unkDict1.headers['x-padding'], undefined);
    assert.ok(String(unk1.headers['content-type']).includes('application/json'));
    assert.ok(String(unkDict1.headers['content-type']).includes('application/json'));

    // 验证未完成鉴权的随机 UUID 探测会话：无论裸 GET、极短填充还是标准 64 字节填充，未通过首帧凭证校验前一律不回写 x-padding；浏览器/扫描器 UA 0ms 直接返回 404
    const scannerGet = await httpReq(`/api/v1/${crypto.randomUUID()}`, { headers: { 'User-Agent': 'curl/8.5.0' } });
    assert.strictEqual(scannerGet.status, 404);
    const browserNavGet = await httpReq(`/api/v1/${crypto.randomUUID()}`, { headers: { Accept: 'text/html', 'Sec-Fetch-Dest': 'document' } });
    assert.strictEqual(browserNavGet.status, 404);

    const unauthSid = crypto.randomUUID();
    const unauthProbe = makeClient(false);
    const gUnauth = unauthProbe.request('GET', `/api/v1/${unauthSid}?x_padding=1`);
    const gUnauthRes = await gUnauth.resp;
    assert.strictEqual(gUnauthRes.status, 404);
    assert.strictEqual(gUnauthRes.headers['x-padding'], undefined);
    gUnauth.abort();
    const validPad64 = 'X'.repeat(64);
    const paddedSid = crypto.randomUUID();
    const gPadded = unauthProbe.request('GET', `/api/v1/${paddedSid}?x_padding=${validPad64}`);
    const gPaddedRes = await gPadded.resp;
    assert.strictEqual(gPaddedRes.headers['x-padding'], undefined);
    gPadded.abort();

    // 验证携带合法首帧凭证的真实并发会话在 GET 与 POST 响应上均正常获得 x-padding
    const authPaddedSid = crypto.randomUUID();
    const gAuthPad = unauthProbe.request('GET', `/api/v1/${authPaddedSid}?x_padding=${validPad64}`);
    const pAuthPad = httpReq(`/api/v1/${authPaddedSid}/0?x_padding=${validPad64}`, {
      method: 'POST',
      body: Buffer.concat([frameHeader(1, '127.0.0.1', TP), Buffer.from('pad-check')]),
    });
    const [gAuthRes, pAuthRes] = await Promise.all([gAuthPad.resp, pAuthPad]);
    assert.strictEqual(pAuthRes.status, 200);
    assert.strictEqual(gAuthRes.status, 200);
    assert.ok(typeof gAuthRes.headers['x-padding'] === 'string' && gAuthRes.headers['x-padding'].length >= 100);
    assert.ok(typeof pAuthRes.headers['x-padding'] === 'string' && pAuthRes.headers['x-padding'].length >= 100);
    gAuthPad.abort();
    const raceBadSid = crypto.randomUUID();
    const gRaceBad = unauthProbe.request('GET', `/api/v1/${raceBadSid}`);
    const pRaceBad = httpReq(`/api/v1/${raceBadSid}/0`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.214' },
      body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
    });
    const [gRaceRes, pRaceRes] = await Promise.all([gRaceBad.resp, pRaceBad]);
    assert.strictEqual(pRaceRes.status, 404);
    assert.strictEqual(gRaceRes.status, 404);
    assert.strictEqual(gRaceRes.headers['x-padding'], undefined);
    gRaceBad.abort();
    unauthProbe.close();
    await new Promise((r) => setTimeout(r, 50));
    const afterUnauth = await httpReq(`/api/v1/${unauthSid}/0`, { method: 'POST', body: Buffer.from('probe') });
    assert.strictEqual(afterUnauth.status, 404);
    assert.strictEqual(afterUnauth.headers['x-padding'], undefined);

    // 验证弱网切网/浏览器取消连接时，空 GET /api/v1/<sid> 断连（未提交错误凭证）绝不误封正常用户 IP
    const weakNetUserIp = '203.0.113.210';
    for (let i = 0; i < 6; i++) {
      const cProbe = makeClient(false);
      const gp = cProbe.request('GET', `/api/v1/${crypto.randomUUID()}`, { 'cf-connecting-ip': weakNetUserIp });
      await gp.resp;
      gp.abort();
      cProbe.close();
      await new Promise((r) => setTimeout(r, 20));
    }
    const stillValidUser = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { 'CF-Connecting-IP': weakNetUserIp, 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(stillValidUser.status, 200);

    // 验证 packet-up seq=0 非法凭证预校验：直接返回 404 JSON 且不返回 X-Padding
    const pktAttackerIp = '203.0.113.215';
    const badPkt0 = await httpReq(`/api/v1/${crypto.randomUUID()}/0`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': pktAttackerIp },
      body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
    });
    assert.strictEqual(badPkt0.status, 404);
    assert.strictEqual(badPkt0.headers['x-padding'], undefined);

    // 验证 stream-up 非法凭证单次失败严格计 1 次（2 次失败时尚未达到 banMax=3 不误封，第 3 次失败后精确封禁）
    const exactCountIp = '203.0.113.219';
    const sendBadStreamUp = async () => {
      const badSid = crypto.randomUUID();
      const cBad = makeClient(false);
      const gBad = cBad.request('GET', `/api/v1/${badSid}`, { 'cf-connecting-ip': exactCountIp });
      await gBad.resp;
      const rUpBad = await httpReq(`/api/v1/${badSid}`, {
        method: 'POST',
        headers: { 'CF-Connecting-IP': exactCountIp },
        body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
      });
      assert.strictEqual(rUpBad.status, 404);
      assert.strictEqual(rUpBad.headers['x-padding'], undefined);
      gBad.abort();
      cBad.close();
      await new Promise((r) => setTimeout(r, 30));
    };
    await sendBadStreamUp();
    await sendBadStreamUp();
    const stillUnbanned = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { 'CF-Connecting-IP': exactCountIp, 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(stillUnbanned.status, 200);
    await sendBadStreamUp();
    const nowBanned = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { 'CF-Connecting-IP': exactCountIp, 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(nowBanned.status, 404);

    // 验证 stream-one 首包预校验：封禁前后均统一返回 404 JSON，绝不提前暴露 200 text/event-stream 或 x-padding
    const attackerIp = '203.0.113.99';
    for (let i = 0; i < 3; i++) {
      const rBad = await httpReq(PATHP + '/', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': attackerIp },
        body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
      });
      assert.strictEqual(rBad.status, 404);
      assert.strictEqual(rBad.headers['x-padding'], undefined);
      assert.ok(String(rBad.headers['content-type']).includes('application/json'));
    }
    const bannedResp = await httpReq(PATHP + '/', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': attackerIp },
      body: frameHeader(1, '127.0.0.1', TP, UUID),
    });
    assert.strictEqual(bannedResp.status, 404);
    assert.strictEqual(bannedResp.headers['x-padding'], undefined);

    // 验证敏感管理/档案入口同样具备暴力枚举自动封禁保护
    const scannerIp = '203.0.113.188';
    for (let i = 0; i < 3; i++) {
      const rScan = await httpReq(`/api/v1/profile/${crypto.randomUUID()}`, {
        headers: { 'CF-Connecting-IP': scannerIp, 'User-Agent': 'ArcadeClient/6.45' },
      });
      assert.strictEqual(rScan.status, 404);
    }
    const blockedValidProfile = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { 'CF-Connecting-IP': scannerIp, 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(blockedValidProfile.status, 404);

    // 验证伪造左端 X-Forwarded-For 与 X-Real-IP 无法绕过真实右端公网 IP 自动封禁
    const realSpooferIp = '203.0.113.233';
    for (let i = 0; i < 3; i++) {
      const rSpoof = await httpReq(PATHP + '/', {
        method: 'POST',
        headers: {
          'X-Real-IP': `198.51.100.${90 + i}`,
          'X-Forwarded-For': `198.51.100.${10 + i}, ${realSpooferIp}`,
        },
        body: frameHeader(1, '127.0.0.1', TP, crypto.randomUUID()),
      });
      assert.strictEqual(rSpoof.status, 404);
    }
    const blockedSpoofer = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: {
        'X-Real-IP': '198.51.100.250',
        'X-Forwarded-For': `198.51.100.251, ${realSpooferIp}`,
        'User-Agent': 'ArcadeClient/6.45',
      },
    });
    assert.strictEqual(blockedSpoofer.status, 404);
  });

  await run('healthz + readyz + stats JSON + Prometheus metrics + 404', async () => {
    const h = await httpReq('/healthz');
    assert.strictEqual(h.status, 200);
    assert.strictEqual(h.body.toString(), 'ok');

    const rdy = await httpReq('/readyz');
    assert.strictEqual(rdy.status, 200);
    assert.strictEqual(rdy.body.toString(), 'ready');

    // 验证极速 CLI 健康检查探针 (--healthcheck) 对存活端口与显式 --listen 参数一致返回 0、对未监听端口返回 1
    const hcOk = await new Promise((r) => {
      const p = spawn(process.execPath, [ENTRY, '--healthcheck', '--listen', '127.0.0.1'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
      p.on('exit', r);
    });
    assert.strictEqual(hcOk, 0);
    const hcFail = await new Promise((r) => {
      const p = spawn(process.execPath, [ENTRY, '--healthcheck', '--port', '1'], { stdio: 'ignore' });
      p.on('exit', r);
    });
    assert.strictEqual(hcFail, 1);

    let st = await httpReq(`/api/v1/metrics/${UUID}?detail=1`);
    assert.strictEqual(st.status, 200);
    let j = JSON.parse(st.body.toString());
    for (let waitIdx = 0; waitIdx < 50 && !(j.edge && j.edge.ready); waitIdx++) {
      await new Promise((r) => setTimeout(r, 120));
      st = await httpReq(`/api/v1/metrics/${UUID}?detail=1`);
      j = JSON.parse(st.body.toString());
    }
    assert.ok(out.includes('将在 2s 后自动重试'), 'expected cold-start sync binary retry log');
    assert.ok(j.totalChannels >= 10 && j.authFailures >= 3 && j.banned >= 1 && j.edge && j.edge.enabled && j.edge.ready && j.selfCheck && j.selfCheck.ok);
    assert.strictEqual(j.bufferReservedBytes, 0);
    assert.strictEqual(typeof j.dohBypassed, 'boolean');
    assert.strictEqual(j.edge.protocol, 'http2');
    assert.ok(j.edge.restarts >= 1);
    assert.ok(Array.isArray(j.recentAlerts) && j.recentAlerts.some((a) => a.component === 'stage-sync'));
    assert.ok(j.edge.haConnections >= 1 && Array.isArray(j.edge.locations) && j.edge.locations.includes('lax01'));

    // 验证生产日志隐私脱敏：目标出站域名与客户端完整公网 IP 不出现在标准输出流中
    const domainBytes = Buffer.from('secret-audit-target.invalid');
    const domainHeader = Buffer.concat([
      Buffer.from([0]),
      Buffer.from(UUID.replace(/-/g, ''), 'hex'),
      Buffer.from([0, 1, 0x01, 0xbb, 2, domainBytes.length]),
      domainBytes,
    ]);
    await httpReq(PATHP + '/', { method: 'POST', body: domainHeader });
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(out.includes('secret-audit-target.invalid'), false);
    assert.strictEqual(out.includes('203.0.113.99'), false);

    const prom = await httpReq(`/api/v1/metrics/${UUID}?format=prometheus`);
    assert.strictEqual(prom.status, 200);
    const promText = prom.body.toString();
    assert.ok(
      promText.includes('arcade_channels_total ') &&
      promText.includes('arcade_edge_enabled 1') &&
      promText.includes('arcade_edge_ha_connections ') &&
      promText.includes('arcade_edge_request_errors_total ') &&
      promText.includes('arcade_buffer_reserved_bytes 0') &&
      promText.includes('arcade_doh_bypassed ') &&
      promText.includes('arcade_selfcheck_ok 1') &&
      promText.includes('arcade_eventloop_lag_ms ')
    );
    assert.strictEqual(typeof j.eventLoopLagMs, 'number');

    const expectedScheme = stageToken('scheme');
    const expectedTransport = stageToken('transport');

    // 验证旧路径（/sub/<UUID>、/api/v1/sub/<UUID>、/profile/<UUID>、/admin/<UUID>、/__stats/<UUID>）已全部移除并返回 404
    for (const removedPath of [`/sub/${UUID}`, `/api/v1/sub/${UUID}`, `/profile/${UUID}`, `/admin/${UUID}`, `/__stats/${UUID}`]) {
      const resRemoved = await httpReq(removedPath, { headers: { Host: 'example.com' } });
      assert.strictEqual(resRemoved.status, 404, `expected 404 for removed path ${removedPath}`);
    }

    // 验证唯一档案导出入口 /api/v1/profile/<UUID>：通用客户端 User-Agent 返回 Base64 主备双通道配置
    const b64Edge = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { Host: 'example.com', 'X-Forwarded-Proto': 'https', 'User-Agent': 'ArcadeClient/6.45' },
    });
    assert.strictEqual(b64Edge.status, 200);
    assert.strictEqual(b64Edge.headers['x-padding'], undefined);
    assert.ok(String(b64Edge.headers['content-type']).includes('text/plain'));
    assert.ok(b64Edge.headers['subscription-userinfo'] && b64Edge.headers['subscription-userinfo'].includes('upload=') && b64Edge.headers['subscription-userinfo'].includes('total='));
    const decodedEdgeLines = Buffer.from(b64Edge.body.toString().trim(), 'base64').toString('utf8').trim().split('\n');
    assert.strictEqual(decodedEdgeLines.length, 2);
    assert.ok(decodedEdgeLines[0].startsWith(`${expectedScheme}${UUID}@example.com:443?`));
    assert.ok(decodedEdgeLines[0].includes('path=%2Fapi%2Fv1%2Ftelemetry') && decodedEdgeLines[0].includes('mode=packet-up') && decodedEdgeLines[0].includes('security=tls'));
    assert.match(decodedEdgeLines[0], /#arcade-[0-9a-f]{4}$/);
    assert.ok(decodedEdgeLines[1].includes('mode=packet-up'));
    assert.match(decodedEdgeLines[1], /#arcade-[0-9a-f]{4}-backup$/);
    const parsedUri = new URL(decodedEdgeLines[0]);
    assert.strictEqual(parsedUri.searchParams.get('alpn'), 'h2,http/1.1');
    assert.strictEqual(parsedUri.searchParams.get('fp'), 'chrome');
    const parsedExtra = JSON.parse(parsedUri.searchParams.get('extra'));
    assert.strictEqual(parsedExtra.xPaddingBytes, '100-512');
    assert.ok(JSON.stringify(parsedExtra).includes('"60-150"'));
    assert.strictEqual(parsedExtra.scMaxEachPostBytes, 1000000);
    assert.strictEqual(parsedExtra.scMinPostsIntervalMs, 10);
    const parsedBackupUri = new URL(decodedEdgeLines[1]);
    assert.strictEqual(parsedBackupUri.searchParams.get('alpn'), 'h2,http/1.1');
    assert.strictEqual(parsedBackupUri.searchParams.get('fp'), 'chrome');
    const parsedBackupExtra = JSON.parse(parsedBackupUri.searchParams.get('extra'));
    assert.strictEqual(parsedBackupExtra.scMinPostsIntervalMs, 30);
    assert.ok(JSON.stringify(parsedBackupExtra).includes('"2-4"'));

    // 验证自建无缓冲 h2c 网关可通过 ?mode=auto 显式解锁全双工主通道档位
    const b64CustomMode = await httpReq(`/api/v1/profile/${UUID}?mode=auto`, {
      headers: { Host: 'example.com', 'X-Forwarded-Proto': 'https', 'User-Agent': 'ArcadeClient/6.45' },
    });
    const decodedCustomLines = Buffer.from(b64CustomMode.body.toString().trim(), 'base64').toString('utf8').trim().split('\n');
    assert.ok(decodedCustomLines[0].includes('mode=auto'));
    assert.ok(decodedCustomLines[1].includes('mode=packet-up'));

    // 验证社交预览机器人、命令行采集工具与空 UA 访问档案入口时均自动返回云存档伪装（除非显式携带 export=1）
    for (const botUa of ['', 'curl/8.5.0', 'Go-http-client/2.0', 'TelegramBot (like TwitterBot)', 'Slackbot-LinkExpanding 1.0', 'Mozilla/5.0 (compatible; CensysInspect/1.1)']) {
      const botResp = await httpReq(`/api/v1/profile/${UUID}`, {
        headers: { Host: 'example.com', 'User-Agent': botUa },
      });
      assert.strictEqual(botResp.status, 200);
      assert.strictEqual(botResp.headers['subscription-userinfo'], undefined);
      assert.ok(String(botResp.headers['content-type']).includes('application/json'));
      const botSave = JSON.parse(botResp.body.toString('utf8'));
      assert.match(botSave.player, /^OP-[0-9A-F]{6}$/);
    }
    const curlExplicitExport = await httpReq(`/api/v1/profile/${UUID}?export=1`, {
      headers: { Host: 'example.com', 'User-Agent': 'curl/8.5.0' },
    });
    assert.strictEqual(curlExplicitExport.status, 200);
    assert.ok(String(curlExplicitExport.headers['content-type']).includes('text/plain'));

    // 验证本地/直连 HTTP 访问（且 URL 查询参数如 ?target=yaml&raw=1 完全失效，仅依据 User-Agent 识别）
    const b64Local = await httpReq(`/api/v1/profile/${UUID}?target=yaml&raw=1`, {
      headers: { Host: '127.0.0.1:8080', 'User-Agent': 'GenericClient/1990' },
    });
    assert.strictEqual(b64Local.status, 200);
    assert.strictEqual(b64Local.headers['x-robots-tag'], 'noindex, nofollow');
    assert.ok(String(b64Local.headers['content-type']).includes('text/plain'));
    assert.ok(b64Local.headers['subscription-userinfo'] && b64Local.headers['subscription-userinfo'].includes('upload='));
    const localLines = Buffer.from(b64Local.body.toString().trim(), 'base64').toString('utf8').trim().split('\n');
    assert.strictEqual(localLines.length, 2);
    assert.ok(localLines[0].startsWith(`${expectedScheme}${UUID}@127.0.0.1:8080?`));
    assert.ok(localLines[0].includes('security=none') && localLines[0].includes('mode=auto') && localLines[0].includes('host=127.0.0.1'));
    assert.match(localLines[0], /#arcade-[0-9a-f]{4}$/);
    assert.ok(localLines[1].includes('mode=packet-up'));
    assert.match(localLines[1], /#arcade-[0-9a-f]{4}-backup$/);

    // 验证畸形 Host 注入防护与非对象 JSON 载荷拒绝
    const badHostResp = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: { Host: 'evil.com@attacker.tld\t', 'User-Agent': 'GenericClient/1990' },
    });
    assert.strictEqual(badHostResp.status, 200);
    const badHostDecoded = Buffer.from(badHostResp.body.toString().trim(), 'base64').toString('utf8');
    assert.strictEqual(badHostDecoded.includes('attacker.tld'), false);
    assert.ok(badHostDecoded.includes('@127.0.0.1:'));
    const badScoreArr = await httpReq('/api/v1/score', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: Buffer.from('[1,2,3]'),
    });
    assert.strictEqual(badScoreArr.status, 400);

    // 验证人工审查/浏览器直接导航探测：优雅伪装为“玩家游戏云存档与成就同步快照 (Savegame Cloud Sync)”
    const browserHtml = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: {
        Host: 'example.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9',
        'Sec-Fetch-Dest': 'document',
      },
    });
    assert.strictEqual(browserHtml.status, 200);
    assert.ok(String(browserHtml.headers['content-type']).includes('text/html'));
    assert.ok(browserHtml.body.toString().includes('CLOUD SAVEGAME ARCHIVE'));
    assert.match(browserHtml.body.toString(), /OP-[0-9A-F]{6}/);
    assert.ok(browserHtml.body.toString().includes('achievements'));

    const browserJson = await httpReq(`/api/v1/profile/${UUID}`, {
      headers: {
        Host: 'example.com',
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Sec-Fetch-Dest': 'document',
        Accept: 'application/json',
      },
    });
    assert.strictEqual(browserJson.status, 200);
    const saveState = JSON.parse(browserJson.body.toString('utf8'));
    assert.strictEqual(saveState.status, 'ok');
    assert.match(saveState.player, /^OP-[0-9A-F]{6}$/);
    assert.ok(saveState.cloudBackup && Array.isArray(saveState.cloudBackup.achievements));
    assert.ok(saveState.signature && typeof saveState.signature === 'string');

    // 验证即使浏览器 User-Agent，只要带 format=proxy 或 export=1 参数，依然正常输出配置
    const browserWithParam = await httpReq(`/api/v1/profile/${UUID}?format=proxy`, {
      headers: {
        Host: 'example.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0',
        Accept: 'text/html',
      },
    });
    assert.strictEqual(browserWithParam.status, 200);
    assert.ok(String(browserWithParam.headers['content-type']).includes('text/plain'));
    assert.ok(Buffer.from(browserWithParam.body.toString().trim(), 'base64').toString('utf8').includes(`${expectedScheme}${UUID}@example.com`));

    for (const badAdminPath of [
      '/api/v1/profile/00000000-0000-0000-0000-000000000000',
      '/api/v1/console/00000000-0000-0000-0000-000000000000',
      '/api/v1/metrics/00000000-0000-0000-0000-000000000000',
    ]) {
      const subBad = await httpReq(badAdminPath);
      assert.strictEqual(subBad.status, 404);
      assert.ok(String(subBad.headers['content-type']).includes('application/json'));
      assert.deepStrictEqual(JSON.parse(subBad.body.toString('utf8')), { ok: false, error: 'not found' });
    }

    const admOk = await httpReq(`/api/v1/console/${UUID}`);
    assert.strictEqual(admOk.status, 200);
    assert.strictEqual(admOk.headers['x-frame-options'], 'DENY');
    assert.ok(admOk.headers['content-security-policy'] && admOk.headers['content-security-policy'].includes("script-src 'nonce-"));
    assert.strictEqual(admOk.headers['content-security-policy'].includes("script-src 'self' 'unsafe-inline'"), false);
    const admBody = admOk.body.toString();
    assert.ok(admBody.includes('STAGE TELEMETRY CONSOLE v2.2'));
    assert.ok(admBody.includes('waveCanvas'));
    assert.strictEqual(admBody.includes('innerHTML'), false);
    assert.ok(typeof j.arcadeBytesDown === 'number' && j.arcadeBytesDown > 0);

    // 验证探测扫描无凭证访问 /api/v1/ 优雅回退至游戏实时遥测 JSON
    const probeBase = await httpReq('/api/v1/');
    assert.strictEqual(probeBase.status, 200);
    const probeObj = JSON.parse(probeBase.body.toString('utf8'));
    assert.ok(probeObj.pulse && probeObj.leaderboard);

    // 验证唯一档案导出入口 /api/v1/profile/<UUID>：依据规则引擎客户端 User-Agent 自动返回完整 YAML
    const uaTokens = stageToken('clientUaPattern').split('|').slice(0, 5);
    for (const tok of uaTokens) {
      const ua = `${tok.replace(/\\b/g, '')}/1.18.0`;
      const yamlResp = await httpReq(`/api/v1/profile/${UUID}`, {
        headers: { Host: 'game.example.com', 'User-Agent': ua },
      });
      assert.strictEqual(yamlResp.status, 200, `failed for UA ${ua}`);
      assert.strictEqual(yamlResp.headers['x-padding'], undefined);
      assert.ok(String(yamlResp.headers['content-type']).includes('text/yaml'));
      assert.ok(yamlResp.headers['subscription-userinfo'] && yamlResp.headers['subscription-userinfo'].includes('upload='));
      const yamlBody = yamlResp.body.toString('utf8');
      assert.ok(yamlBody.includes('proxies:') && yamlBody.includes(`network: ${expectedTransport}`) && yamlBody.includes(`${expectedTransport}-opts:`));
      assert.match(yamlBody, /"arcade-[0-9a-f]{4}"/);
      assert.match(yamlBody, /"arcade-[0-9a-f]{4}-backup"/);
      const backupIdx = yamlBody.indexOf('-backup"');
      const groupsIdx = yamlBody.indexOf('proxy-groups:');
      const primaryBlock = yamlBody.slice(0, backupIdx);
      const backupBlock = yamlBody.slice(backupIdx, groupsIdx);
      assert.ok(primaryBlock.includes('      - h2\n') && primaryBlock.includes('      - http/1.1\n') && primaryBlock.includes('client-fingerprint: chrome'));
      assert.ok(backupBlock.includes('      - h2\n') && backupBlock.includes('      - http/1.1\n') && backupBlock.includes('client-fingerprint: chrome'));
      assert.ok(yamlBody.includes('proxy-groups:') && yamlBody.includes('tun:') && yamlBody.includes('mtu: 1400') && yamlBody.includes('udp-timeout: 60') && yamlBody.includes('find-process-mode: off') && yamlBody.includes('prefer-h3: false') && yamlBody.includes('interval: 600') && yamlBody.includes('interval: 900'));
      assert.ok(yamlBody.includes('IP-CIDR,1.1.1.1/32,') && yamlBody.includes('IP-CIDR,8.8.8.8/32,'));
      assert.ok(yamlBody.includes('max-concurrency:') && yamlBody.includes('sc-min-posts-interval: 10') && !yamlBody.includes('fallback-filter:') && yamlBody.includes('FALLBACK'));
      assert.ok(yamlBody.indexOf('"🛡️ FALLBACK"') < yamlBody.indexOf('"⚡ AUTO-BEST"'));
      assert.ok(yamlBody.includes('sniffer:') && yamlBody.includes('direct-nameserver:') && yamlBody.includes('nameserver-policy:') && yamlBody.includes('h-keep-alive-period: 30') && yamlBody.includes('GEOIP,CN,DIRECT,no-resolve'));
    }

    for (const unauthPath of [
      '/api/v1/metrics/00000000-0000-0000-0000-000000000000',
      '/api/v1/console/00000000-0000-0000-0000-000000000000',
    ]) {
      const resUnauth = await httpReq(unauthPath);
      assert.strictEqual(resUnauth.status, 404, `expected 404 for ${unauthPath}`);
    }

    const nf = await httpReq('/nope');
    assert.strictEqual(nf.status, 404);
    assert.ok(String(nf.headers['content-type']).includes('application/json'));
    const nfHtml = await httpReq('/nope', { headers: { Accept: 'text/html' } });
    assert.strictEqual(nfHtml.status, 404);
    assert.ok(String(nfHtml.headers['content-type']).includes('text/html') && nfHtml.body.toString('utf8').includes('STAGE NOT FOUND'));

    // 验证 CORS OPTIONS 预检返回固定标准响应头，不任意反射探测请求中的自定义头
    const optRes = await httpReq('/api/v1/', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://probe.example.net',
        'Access-Control-Request-Method': 'DELETE',
        'Access-Control-Request-Headers': 'X-Probe-Reflect',
      },
    });
    assert.strictEqual(optRes.status, 204);
    assert.strictEqual(optRes.headers['access-control-allow-origin'], '*');
    assert.strictEqual(optRes.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
    assert.strictEqual(optRes.headers['access-control-allow-headers'], 'Content-Type');
  });

  await run('compliance: zero sensitive terms in codebase & docs', async () => {
    const rootDir = path.resolve(__dirname, '..');
    const filesToScan = [
      'README.md', 'LICENSE', 'index.js', 'Dockerfile', 'docker-compose.yml', 'package.json',
      ...fs.readdirSync(path.join(rootDir, 'src')).map((f) => path.join('src', f)),
      ...fs.readdirSync(path.join(rootDir, 'public')).map((f) => path.join('public', f)),
      ...fs.readdirSync(path.join(rootDir, 'test')).map((f) => path.join('test', f)),
    ];
    const forbiddenWords = [
      stageToken('scheme').replace(/:\/\/$/, ''),
      stageToken('transport'),
      stageToken('workerBin'),
      stageToken('workerOrg'),
      '\u8ba2\u9605', '\u8282\u70b9', '\u4ee3\u7406', '\u53cd\u4ee3', '\u7a7f\u900f', '\u96a7\u9053',
    ];
    for (const rel of filesToScan) {
      const full = path.join(rootDir, rel);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full, 'utf8').toLowerCase();
      for (const word of forbiddenWords) {
        assert.strictEqual(
          content.includes(word.toLowerCase()),
          false,
          `forbidden term found in ${rel}`
        );
      }
    }
    const gitignoreText = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');
    const dockerignoreText = fs.readFileSync(path.join(rootDir, '.dockerignore'), 'utf8');
    const dockerfileText = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
    const envExampleText = fs.readFileSync(path.join(rootDir, '.env.example'), 'utf8');
    const composeText = fs.readFileSync(path.join(rootDir, 'docker-compose.yml'), 'utf8');
    const readmeText = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
    assert.ok(gitignoreText.includes('svc-*') && gitignoreText.includes('*.sha256'));
    assert.ok(dockerignoreText.includes('svc-*') && dockerignoreText.includes('*.sha256'));
    assert.strictEqual(dockerfileText.includes('org.opencontainers.image.source'), false);
    const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const manifestJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'public/manifest.json'), 'utf8'));
    assert.strictEqual(pkgJson.version, '2.2.0');
    assert.strictEqual(pkgJson.engines.node, '>=18.0.0');
    assert.ok(manifestJson.name.includes('6-in-1') && manifestJson.description.includes('Tetris'));
    assert.ok(envExampleText.includes('LISTEN=0.0.0.0') && !envExampleText.includes('LISTEN_IP'));
    assert.ok(composeText.includes('${LISTEN:-0.0.0.0}') && composeText.includes('nofile:') && composeText.includes('no-new-privileges:true') && composeText.includes('read_only: true') && !composeText.includes('LISTEN_IP'));
    assert.ok(readmeText.includes('StartLimitIntervalSec=0') && readmeText.includes('ExecStartPre='));
    const prevListen = CFG.listen;
    CFG.listen = 'invalid-host';
    assert.ok(checkConfig().some((m) => m.includes('LISTEN')));
    CFG.listen = prevListen;
  });

  await run('soak: concurrent mixed h1/h2c burst & memory/FD convergence', async () => {
    const waves = 2;
    const perWave = 12;
    for (let w = 0; w < waves; w++) {
      const tasks = [];
      for (let i = 0; i < perWave; i++) {
        const useH2 = (i % 2) === 0;
        const msg = crypto.randomBytes(8 * 1024);
        tasks.push(streamOne(useH2, frameHeader(1, '127.0.0.1', TP), msg, msg.length).then((d) => assert.ok(d.equals(msg))));
        tasks.push(httpReq('/api/v1/telemetry/soak01/' + (w * perWave + i), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: Buffer.from(JSON.stringify({ t: Date.now(), g: 'tetris', e: 'drop' })),
        }).then((r) => assert.strictEqual(r.status, 200)));
      }
      await Promise.all(tasks);
    }
    let snap = null;
    for (let wait = 0; wait < 50; wait++) {
      await new Promise((r) => setTimeout(r, 80));
      const afterSoak = await httpReq(`/api/v1/metrics/${UUID}`);
      assert.strictEqual(afterSoak.status, 200);
      snap = JSON.parse(afterSoak.body.toString('utf8'));
      if (snap.activeChannels === 0 && snap.bufferReservedBytes === 0) break;
    }
    assert.strictEqual(snap.activeChannels, 0);
    assert.strictEqual(snap.bufferReservedBytes, 0);
    assert.strictEqual(snap.selfCheck.ok, true);
    assert.ok(snap.eventLoopLagMs < 200);
    assert.strictEqual(getTotalReserved(), 0);
  });

  await run('graceful SIGTERM & score flush on exit', async () => {
    srv.kill('SIGTERM');
    const code = await new Promise((r) => srv.on('exit', r));
    assert.strictEqual(code, 0);
    const saved = JSON.parse(fs.readFileSync(path.join(tmpState, 'arcade-scores.json'), 'utf8'));
    assert.strictEqual(saved.snake[0].score, 505);
    assert.strictEqual(saved.tetris[0].score, 1750);
    assert.strictEqual(saved.pacman[0].score, 1750);
  });

  for (const r of results) console.log(r.join('  '));
  tcpEcho.close(); udpEcho.close();
  fs.rmSync(tmpState, { recursive: true, force: true });
  process.exit(results.some((r) => r[0] === 'FAIL') ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
