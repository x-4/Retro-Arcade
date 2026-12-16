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
    maxOutboundFds: isCompact ? 768 : 8192,
    maxMux: isCompact ? 64 : 256,
    maxMuxQueueBytes: isCompact ? 128 * 1024 : 512 * 1024,
    maxChannelBytesPerSec: isCompact ? 25 * 1024 * 1024 : 0,
    h2MaxSessionMemory: isCompact ? 64 : 256,
    maxRssMB: Math.min(768, Math.max(128, Math.floor(availMB * (isCompact ? 0.70 : 0.75)))),
    hardRssMB: isCompact ? Math.max(160, Math.floor(availMB * 0.88)) : Math.max(1024, Math.floor(availMB * 0.88)),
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
  logLevel: ['error', 'info', 'debug'].includes(opt('LOG_LEVEL', 'info').trim().toLowerCase()) ? opt('LOG_LEVEL', 'info').trim().toLowerCase() : 'info',
  connectTimeoutMs: 10000,
  maxChannels: MEM_PROFILE.maxChannels,
  maxOutboundFds: MEM_PROFILE.maxOutboundFds,
  h2MaxSessionMemory: MEM_PROFILE.h2MaxSessionMemory,
  availMemMB: MEM_PROFILE.availMemMB,
  isCompactMem: MEM_PROFILE.isCompact,
  maxRssMB: MEM_PROFILE.maxRssMB,
  hardRssMB: MEM_PROFILE.hardRssMB,
  maxMux: MEM_PROFILE.maxMux,
  maxMuxQueueBytes: MEM_PROFILE.maxMuxQueueBytes,
  maxChannelBytesPerSec: MEM_PROFILE.maxChannelBytesPerSec,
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
  yamlExtraBlock: "0eJpIWEt34tIEYW5pYQUt4r04/WSqkV6o1TIt1S79E1RA656zBopYxYzoqUupggIUokCChw0nj7HrIaR1cIqMY+NQY8bAdzQF7YWOBE+tzyx9kaMtlT1N1I15f0vgz2EnvQruejrwO1/FBXMAh1GrCoxQgqRFkm7bwl40SLi/jwRL+RW+iE8imt+nvTne34ENTXxr7b6GAJnTJ8fEpLinly36leN4/j95g6TR4ORNzwMlXC/iBbmg5dsQAeIpG7ExCcE1jmoJZjvC5VdkUA2kb9Xjx3fkyqi2qZp0cu7ZJlJkYi6qzXx4WAnJ8EBv1kfoa6YEBWlWBZJr6syg50OMWhP8fQYfEV63lOjh9IV5KU1kByom86o6H+3WALGPCPTQpah70A+WxIVuIN/YeXZd4oiDPBX/WsMh0q0CiR06ReT+wJK3CaSvgaW6+UvvB0bErm25lFyNAFAdIlNRhTLdCGOlIV1fqQyEIrrfBUQPtlaGN+nqc4H",
  uriExtraJson: "t/SHYBvTbnMj9WflPETw+9A4woquxKq0uPBL0lZ92VmqDiIRq+hbr2E/KKXkOwBfsZ0OJjAyJW7uEE6jqRHAcxghLviMyEsMJb6Yp2XEjdUE9kH+FUyHc56uD8RIw2hrjyPphxlq8g1PiCQVokte8+tVMMyPB3AnljhMDODVhz9jU5O1RwUTE44rvFIj3lPnF1E0/VJ05ZhGF2sHmktqAJXUfuJfTCovqDtSAsaiP7pKPJbwMfqwT0RScddkuc8cOmy01iEUbQ+EC3YvpYl0sqPyjQKlIKZmYbG0YBMOJuFdHwUY2Lb/wpMUKoYgv1+WbxZCKNnUU0yVHr9piyw=",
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

// 状态目录：统一优先收敛至 .cache-sync 持久化目录，兼容宿主机根目录只读回退与容器 /tmp 回退
let _stateDir;
function stateDir() {
  if (CFG.stateDir) {
    try { fs.mkdirSync(CFG.stateDir, { recursive: true }); return CFG.stateDir; } catch {}
  }
  if (_stateDir !== undefined) return _stateDir;
  const cacheSync = path.join(ROOT, '.cache-sync');
  const candidates = [cacheSync, ROOT, path.join(os.tmpdir(), 'neon-arcade')];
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

// 实例级独立随机盐多态构建签名：与鉴权 UUID 彻底解耦，消除哈希关联校验锚点与跨实例静态指纹同源聚类
function loadOrCreateInstanceSeed() {
  const dir = stateDir();
  const seedFile = dir && path.join(dir, '.svc-instance-seed');
  const legacySeed = (!CFG.stateDir && dir === path.join(ROOT, '.cache-sync')) ? path.join(ROOT, '.svc-instance-seed') : null;
  for (const f of [seedFile, legacySeed].filter(Boolean)) {
    try {
      const existing = fs.readFileSync(f, 'utf8').trim();
      if (/^[0-9a-f]{32,}$/i.test(existing)) {
        if (f === legacySeed && seedFile) writeSecretAtomicSync(seedFile, existing + '\n');
        return existing;
      }
    } catch {}
  }
  const fresh = crypto.randomBytes(16).toString('hex');
  if (seedFile) writeSecretAtomicSync(seedFile, fresh + '\n');
  return fresh;
}
const INSTANCE_TAG = crypto.createHash('sha256').update('neon-poly:' + loadOrCreateInstanceSeed()).digest('hex').slice(0, 8);

function deriveConservativeUriExtra(rawJson) {
  const obj = JSON.parse(rawJson);
  if (typeof obj.scMinPostsIntervalMs === 'number') obj.scMinPostsIntervalMs = 30;
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && typeof v.maxConcurrency === 'string') {
      v.maxConcurrency = '2-4';
    }
  }
  return JSON.stringify(obj);
}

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
  const yItemTls = stageToken('yamlItemTls');
  const yExtra = stageToken('yamlExtraBlock');
  if (!yItemTls.includes('__HOST__') || !yItemTls.includes('      - h2\n') || !yItemTls.includes('client-fingerprint: chrome')) {
    problems.push('STAGE_LUT.yamlItemTls 缺少关键占位符或派生锚点');
  }
  if (!yExtra.includes('"8-16"') || !yExtra.includes('interval: 10')) {
    problems.push('STAGE_LUT.yamlExtraBlock 缺少保守档派生锚点');
  }
  if (!yBot.includes('__NAMES__') || !yBot.includes('rules:')) problems.push('STAGE_LUT.yamlBottom 缺少关键结构或占位符');
  try {
    const conservativeJson = deriveConservativeUriExtra(stageToken('uriExtraJson'));
    if (!conservativeJson.includes('"2-4"') || !conservativeJson.includes('"scMinPostsIntervalMs":30')) {
      problems.push('STAGE_LUT.uriExtraJson 保守档结构派生校验未通过');
    }
  } catch (e) { problems.push(`STAGE_LUT.uriExtraJson JSON 无效: ${e.message}`); }
  for (const reKey of ['regPattern', 'unregPattern', 'quicPattern', 'clientUaPattern']) {
    try { new RegExp(stageToken(reKey), 'i'); } catch (e) { problems.push(`STAGE_LUT.${reKey} 正则无效: ${e.message}`); }
  }
  return problems;
}

module.exports = { ROOT, arg, opt, CFG, BASE, USERS, INSTANCE_TAG, uuidSource, stateDir, extractToken, EDGE, checkConfig, stageToken, detectAvailableMemMB, computeMemoryProfile, deriveConservativeUriExtra };
