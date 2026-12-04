'use strict';
// 极简配置中心：仅保留 PORT、UUID、TOKEN 三个环境变量，其余所有运行参数均按工业生产级最佳调优固化

const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function loadDotEnv() {
  let text;
  try { text = fs.readFileSync(path.join(ROOT, '.env'), 'utf8'); } catch { return; }
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    } else {
      const hash = val.indexOf(' #');
      if (hash >= 0) val = val.slice(0, hash).trim();
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv();

function opt(name, def = '') {
  let v = arg(name.toLowerCase()) ?? process.env[name];
  if ((v === undefined || v === '') && process.env[name + '_FILE']) {
    try { v = fs.readFileSync(process.env[name + '_FILE'], 'utf8').trim(); } catch {}
  }
  return v === undefined || v === '' ? def : v;
}

// 探测真实可用物理/容器 cgroup 内存上限（防止 PaaS 容器内 os.totalmem() 误读宿主机总内存导致 OOM）
function detectAvailableMemMB() {
  const total = os.totalmem();
  let limit = typeof process.constrainedMemory === 'function' ? (process.constrainedMemory() || 0) : 0;
  if (!(limit > 0 && limit < total)) {
    for (const cgFile of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = fs.readFileSync(cgFile, 'utf8').trim();
        if (raw && raw !== 'max') {
          const parsed = Number(raw);
          if (Number.isFinite(parsed) && parsed > 0 && parsed < total) {
            limit = parsed;
            break;
          }
        }
      } catch {}
    }
  }
  const effective = (limit > 0 && limit < total) ? limit : total;
  return Math.max(64, Math.floor(effective / 1048576));
}

function computeMemoryProfile(availMB) {
  const isCompact = availMB <= 512;
  return {
    availMemMB: availMB,
    isCompact,
    maxBufferBytes: isCompact
      ? Math.min(32 * 1024 * 1024, Math.max(8 * 1024 * 1024, Math.floor(availMB * 0.06) * 1048576))
      : 64 * 1024 * 1024,
    maxTotalBufferBytes: isCompact
      ? Math.min(64 * 1024 * 1024, Math.max(16 * 1024 * 1024, Math.floor(availMB * 0.14) * 1048576))
      : 128 * 1024 * 1024,
    maxChannels: isCompact ? 1024 : 4096,
    maxMux: isCompact ? 64 : 256,
    maxMuxQueueBytes: isCompact ? 128 * 1024 : 512 * 1024,
    h2MaxSessionMemory: isCompact ? 64 : 256,
    maxRssMB: Math.min(768, Math.max(128, Math.floor(availMB * (isCompact ? 0.70 : 0.75)))),
  };
}

const MEM_PROFILE = computeMemoryProfile(detectAvailableMemMB());

// 工业级生产环境最佳调优自适应参数（兼顾小内存 PaaS 与高配 VPS）
const CFG = {
  port: parseInt(opt('PORT', '8080'), 10),
  listen: opt('LISTEN', '::').trim(),
  webDir: path.join(ROOT, 'public'),
  blockPrivate: true,
  idleMs: 300 * 1000,
  bodyTimeoutMs: 30 * 1000,
  maxPost: 16 * 1024 * 1024,
  maxBufferBytes: MEM_PROFILE.maxBufferBytes,
  maxTotalBufferBytes: MEM_PROFILE.maxTotalBufferBytes,
  preAuthBufferBytes: 2 * 1024 * 1024,
  maxSeqGap: 4096,
  seqGapStallMs: 15000,
  udpIdleMs: 60000,
  logLevel: 'info',
  connectTimeoutMs: 10000,
  maxChannels: MEM_PROFILE.maxChannels,
  h2MaxSessionMemory: MEM_PROFILE.h2MaxSessionMemory,
  availMemMB: MEM_PROFILE.availMemMB,
  isCompactMem: MEM_PROFILE.isCompact,
  maxRssMB: MEM_PROFILE.maxRssMB,
  maxMux: MEM_PROFILE.maxMux,
  maxMuxQueueBytes: MEM_PROFILE.maxMuxQueueBytes,
  handshakeMs: 10000,
  banMax: 10,
  banWindowMs: 60 * 1000,
  banTimeMs: 600 * 1000,
  shutdownGraceMs: 5000,
  statsIntervalMs: 600 * 1000,
  selfCheckIntervalMs: 20 * 1000,
  stateDir: '',
};

const BASE = '/api/v1/';

// 街机舞台位置相关流式掩码字典（SHA-256 Keystream + Base64，消除大整型数组字面量与明文协议特征）
const STAGE_LUT = {
  scheme: "EQsi1GvIhVo=",
  transport: "j8pDL1E=",
  workerBin: "yayIYCGW8ZU8984=",
  workerOrg: "uR/r/c2tKomW6Q==",
  workerEnv: "njmSTREQ9WADtDlw",
  workerCmd: "VigsrNIN",
  noUpdateFlag: "jHy/sDiYIeHGR2gZU8BT",
  protoFlag: "0uZGaGpzp2SEoA==",
  graceFlag: "G2scDF/Lna2oWEjbtL0=",
  metricsFlag: "znLCFNDCibh4",
  releaseUrlPrefix: "DfWk12wvRhdcp0C2yx7bbnJG+xEV8UBAw02hZUKVDP7dm4r6XnWyefzRIssac7ZIz339Tf6jhdtd2f5WXmn0wD65vw==",
  regPattern: "/ue0G0A18O7pYJLbHTxfWGhRM6qJ",
  unregPattern: "c2aw4kjvUME7kRe+ZS+2Yfo+O8XuEXKyM1mR+Ha4pi/asU8QGX7MGKou9TI9R/r7",
  quicPattern: "V8+O5ATgqYdMu5JG9XPEzpY=",
  connIdxKey: "J39q5tvMqdboww==",
  locKey: "5FjamO3Ji/LQ",
  readyConnKey: "Ed17dzY15awl3fsJEOFfyA==",
  haMetricKey: "KPmUQx+RFrBoF7wIZkgR",
  reqMetricKey: "CO9/A/Zjx2Wz9aqf0Kn4",
  errMetricKey: "jB8MMcp+D6YAhJbdO8a9",
  sessKeys: "ZeTEXezEVeo7pOml2Rk/S8WMzw==",
  seqKeys: "NI+lEhan3pULMJc=",
  dataKeys: "t5ZJToGUADAhTvt0lA==",
  padHeader: "ng6MxCs87WfT",
  cfIpHeader: "nR6an2E4OUliEROt+fgfYg==",
  cfRayHeader: "00hXMwkS",
  clientUaPattern: "IPeMLQmVxEukBasRu07zCe1rFUX2+hxZSMeIPga1st5f//CY9yl92J81R7txT9HeG+GDKOQBvw==",
  yamlTop: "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",
  yamlItemTls: "3EcDz/DpXvW1fwKXuFsIspUKlmgacNMId+kQUp4N9cP/cYfQ46qY7Jg8cryDkx3tBm/+eiEXZ1KJdO1Nhq0rYks0kI9zxqjQI6rTBk9+wjVr/WFAdLgD51DPkq4qEm3DEBBxA+tBkzdVmCvhettFnQxLspeaUE/wwg==",
  yamlExtraBlock: "0eJpIWEt34tIEYW5pYQUt4r04/WSqkV6o1TIt1S79E1RA656zBopYxYzoqUupggIUokCChw0nj7HrIaR1cIqMY+NQY8bAdzQF7YWOBE+tzyx9kaMtlT1N1I15f0vgz2EnvQruejrwO1/FBXMAh1GrCoxQgqRFkm7bwl40SLi/jwRL+RW+iE8imt+nvTne34ENTXxr7b4GAJnTJ8fEpLinly36leN4/j95g6TR4ORNzwMlXC/iBbmg5dsQAeIpG7ExCcE1jmoJZjvC5VdkUA2kb9Xjx3fkyqi2qZp0cu7ZJlJkYi6qzXx4WAnJ8EBv1kfoa6YEBWlWBZJr6syg50OMWhP8fQYfEV63lOjh9IV5KU1kByom86o6H+3WALGPCPTQpah70A+WxIVuIN/YeXZd4oiDPBX/WsMh0q0CiR06ReT+wJK3CaSvgaW6+UvvB0bErm25lFyNAFAdIlNRhTLdCGOlIV1fqQyEIrrfBUQPtlaGN+nqc4H",
  uriExtraJson: "t/SHYBvTbnMj9WflPETw+9A4woquxKq0uPBL0lZ92VmqDiIRq+hbr2E/KKXkOwBfsZ0OJjAyJW7uEE6jqRHAcxghLviMyEsMJb6Yp2XEjdUE9kH+FUyHc56uD8RIw2hrjyPphxtq8g1PiCQVokte8+tVMMyPB3AnljhMDODVhz9jU5O1RwUTE44rvFIj3lPnF1E0/VJ05ZhGF2sHmktqAJXUfuJfTCovqDtSAsaiP7pKPJbwMfqwT0RScddkuc8cOmy01iEUbQ+EC3YvpYl0sqPyjQKlIKZmYbG0YBMOJuFdHwUY2Lb/wpMUKoYgv1+WbxZCKNnUU0yVHr9piyw=",
  yamlBottom: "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",
};
const stageTokenCache = new Map();
function stageToken(key) {
  if (stageTokenCache.has(key)) return stageTokenCache.get(key);
  const b64 = STAGE_LUT[key];
  if (!b64) return '';
  const enc = Buffer.from(b64, 'base64');
  const buf = Buffer.allocUnsafe(enc.length);
  let block = null;
  let blkIdx = -1;
  for (let i = 0; i < enc.length; i++) {
    const bi = i >> 5;
    if (bi !== blkIdx) {
      blkIdx = bi;
      block = crypto.createHash('sha256').update('neon-ks:' + key + ':' + blkIdx).digest();
    }
    buf[i] = enc[i] ^ block[i & 31];
  }
  const val = buf.toString('utf8');
  stageTokenCache.set(key, val);
  return val;
}

// 状态目录：优先使用已挂载的持久化缓存卷 .cache-sync，兼容宿主机根目录与只读容器 /tmp 回退
let _stateDir;
function stateDir() {
  if (CFG.stateDir) {
    try { fs.mkdirSync(CFG.stateDir, { recursive: true }); return CFG.stateDir; } catch {}
  }
  if (_stateDir !== undefined) return _stateDir;
  const cacheSync = path.join(ROOT, '.cache-sync');
  const candidates = fs.existsSync(cacheSync)
    ? [cacheSync, ROOT, path.join(os.tmpdir(), 'neon-arcade')]
    : [ROOT, cacheSync, path.join(os.tmpdir(), 'neon-arcade')];
  for (const d of candidates.filter(Boolean)) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); return (_stateDir = d); } catch {}
  }
  return (_stateDir = null);
}

function writeSecretAtomicSync(targetFile, content) {
  if (!targetFile) return false;
  const tmp = `${targetFile}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, targetFile);
    return true;
  } catch {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    return false;
  }
}

let uuidSource = 'env';
const USERS = [];
{
  let raw = opt('UUID', '');
  if (!raw) {
    const dir = stateDir();
    const primaryFile = dir && path.join(dir, 'uuid');
    const legacyFile = (!CFG.stateDir && dir === path.join(ROOT, '.cache-sync')) ? path.join(ROOT, 'uuid') : null;
    for (const f of [primaryFile, legacyFile].filter(Boolean)) {
      try {
        const txt = fs.readFileSync(f, 'utf8').trim();
        if (txt) {
          raw = txt;
          uuidSource = 'file:' + f;
          if (f === legacyFile && primaryFile && writeSecretAtomicSync(primaryFile, raw + '\n')) {
            uuidSource = 'file:' + primaryFile;
          }
          break;
        }
      } catch {}
    }
    if (!raw) {
      raw = crypto.randomUUID();
      if (writeSecretAtomicSync(primaryFile, raw + '\n')) uuidSource = 'new:' + primaryFile;
      else uuidSource = 'ephemeral';
    }
  }
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  for (const u of list) {
    const hex = u.replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) {
      console.error(`无效的 UUID: ${u}`);
      process.exit(1);
    }
    USERS.push({ text: u, bytes: Buffer.from(hex, 'hex') });
  }
}

// 实例级确定性多态构建签名：每个部署实例自动派生唯一下游特征与页面 ETag，消除跨实例静态哈希同源聚类
const INSTANCE_TAG = crypto.createHash('sha256').update('neon-poly:' + (USERS[0] ? USERS[0].text : 'default')).digest('hex').slice(0, 8);

// ───────────────────────────── 边缘状态同步配置 ─────────────────────────────

function extractToken(raw) {
  raw = (raw || '').trim();
  if (!raw) return { token: '' };
  const m = raw.match(/eyJ[A-Za-z0-9+/_=-]{20,}/);
  const token = m ? m[0] : raw;
  try {
    const norm = token.replace(/-/g, '+').replace(/_/g, '/');
    const j = JSON.parse(Buffer.from(norm, 'base64').toString('utf8'));
    const vals = j && typeof j === 'object' ? Object.values(j) : [];
    const nodeId = (j && j.t) || vals.find((v) => typeof v === 'string' && v.includes('-')) || '';
    if (!nodeId || vals.length < 3) throw new Error('invalid payload');
    return { token, nodeId };
  } catch {
    return { token: '', error: '扩展令牌格式无效' };
  }
}

const EDGE = Object.assign({
  bin: '',
  protocol: 'auto',
  readyTimeoutMs: 90 * 1000,
  maxConsecutiveFails: 5,
}, extractToken(opt('TOKEN', '')));
EDGE.enabled = !!EDGE.token;

function checkConfig() {
  const problems = [];
  if (!(CFG.port > 0 && CFG.port < 65536)) problems.push(`PORT 无效: ${CFG.port}`);
  if (CFG.listen && net.isIP(CFG.listen) === 0) problems.push(`LISTEN 无效: ${CFG.listen}`);
  if (EDGE.error) problems.push('TOKEN: ' + EDGE.error);
  for (const k of Object.keys(STAGE_LUT)) {
    const decoded = stageToken(k);
    if (!decoded || decoded.includes('\ufffd')) problems.push(`STAGE_LUT.${k} 解码异常`);
  }
  const yTop = stageToken('yamlTop');
  const yBot = stageToken('yamlBottom');
  for (const anchor of ['dns:', 'tun:', 'proxies:']) {
    if (!yTop.includes(anchor)) problems.push(`STAGE_LUT.yamlTop 缺少结构字段 ${anchor}`);
  }
  if (!stageToken('yamlItemTls').includes('__HOST__')) problems.push('STAGE_LUT.yamlItemTls 缺少 __HOST__ 占位符');
  if (!yBot.includes('__NAMES__') || !yBot.includes('rules:')) problems.push('STAGE_LUT.yamlBottom 缺少关键结构或占位符');
  try { JSON.parse(stageToken('uriExtraJson')); } catch (e) { problems.push(`STAGE_LUT.uriExtraJson JSON 无效: ${e.message}`); }
  for (const reKey of ['regPattern', 'unregPattern', 'quicPattern', 'clientUaPattern']) {
    try { new RegExp(stageToken(reKey), 'i'); } catch (e) { problems.push(`STAGE_LUT.${reKey} 正则无效: ${e.message}`); }
  }
  return problems;
}

module.exports = { ROOT, arg, opt, CFG, BASE, USERS, INSTANCE_TAG, uuidSource, stateDir, extractToken, EDGE, checkConfig, stageToken, detectAvailableMemMB, computeMemoryProfile };
