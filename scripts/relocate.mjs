#!/usr/bin/env node
/**
 * 升级适配脚本：把「当前站点表」映射到新版 AutoShop.exe / SciLexer.dll，给出每个站点的新偏移。
 *
 * 用法：
 *   node scripts/relocate.mjs [旧版原始exe] [新版exe] [旧版原始DLL] [新版DLL] [--dump key,key…] [--json 输出.json]
 *   缺省：AutoShop.exe.bak（上一适配版本的原始备份）→ AutoShop.exe，SciLexer.dll.bak → SciLexer.dll
 *   --dump  对指定 key 的站点打印新旧两版的十六进制窗口（多个 key 用逗号分隔，* 表示全部）
 *   --json  把映射结果写成 JSON，供后续改表时对照
 *
 * 原理（只读，不改任何文件）：
 *   1. 锚点映射：在旧 .text 里按顺序取函数起点（CC 填充之后的第一个字节），解码出函数头 64 字节，
 *      把 rel32、绝对地址这类「随版本漂移的操作数」打码后到新文件里找（同一段代码有多份拷贝时按出现次序配对），
 *      得到 (旧偏移 → 新偏移) 的位移曲线。升级只在少数位置增删代码，位移曲线是分段常数；
 *      相邻锚点位移不同时二分细化出断点。
 *   2. 站点映射：每个站点取前后最近锚点的位移作为候选，到新文件里核对：
 *      仍是 push 指令、立即数符合预期、前后窗口的指令结构不变（只允许 call 相对位移、绝对地址这类操作数变化，
 *      且每个变化的操作数都要单独核对）。候选都不成立时，用「站点指令签名」在新文件里重新搜索。
 *   3. 汇总每个站点的结果与 call 目标的对应关系，供人工确认后更新 lib/ 里的站点表。
 *
 * 退出码 0 = 全部站点通过核对；1 = 有站点存疑。
 */
import fs from "node:fs";
import path from "node:path";
import { SITES } from "../lib/patch.mjs";
import { COLOR_SITES } from "../lib/theme.mjs";
import { DLL_SITES } from "../lib/scilexer.mjs";
import { parsePe, offsetToAbs } from "../lib/pe.mjs";

const DIR = "C:/Inovance Control/AutoShop";
const argv = [];
const DUMP = new Set();
let jsonPath = null;
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--dump") { for (const k of (process.argv[++i] ?? "").split(",")) if (k.trim()) DUMP.add(k.trim()); }
  else if (a.startsWith("--dump=")) { for (const k of a.slice(7).split(",")) if (k.trim()) DUMP.add(k.trim()); }
  else if (a === "--json") jsonPath = process.argv[++i];
  else argv.push(a);
}
const oldExePath = argv[0] ?? path.join(DIR, "AutoShop.exe.bak");
const newExePath = argv[1] ?? path.join(DIR, "AutoShop.exe");
const oldDllPath = argv[2] ?? path.join(DIR, "SciLexer.dll.bak");
const newDllPath = argv[3] ?? path.join(DIR, "SciLexer.dll");

const hex = (n) => "0x" + (n >>> 0).toString(16);
const h32 = (n) => "0x" + (n >>> 0).toString(16).padStart(8, "0");
const ANCHOR_LEN = 64;
const MIN_SOLID = 6;
const SWEEP_STRIDE = 0x4000;
const SWEEP_WINDOW = 0x20000;
const REFINE_GAP = 0x100;
const BEFORE = 32;
const AFTER = 40;
const SITE_LEN = 5; // 68 imm32（push）

function load(p) {
  if (!fs.existsSync(p)) throw new Error("找不到文件：" + p);
  const buf = fs.readFileSync(p);
  return { path: p, buf, pe: parsePe(buf) };
}

function printSections(tag, file) {
  console.log(`\n[${tag}] ${file.buf.length} 字节  ImageBase=${hex(file.pe.imageBase)}  ${file.path}`);
  for (const s of file.pe.secs) {
    console.log(`  ${s.name.padEnd(8)} vaddr=${h32(s.vaddr)} vsize=${h32(s.vsize)} rptr=${h32(s.rptr)} rsize=${h32(s.rsize)}`);
  }
}

const textOf = (file) => {
  const s = file.pe.secs.find((x) => x.name === ".text");
  return { lo: s.rptr, hi: s.rptr + s.rsize };
};

// ───────────────────────── 地址换算 ─────────────────────────
function secOfVa(pe, va) {
  const rva = va - pe.imageBase;
  return pe.secs.find((s) => rva >= s.vaddr && rva < s.vaddr + s.vsize) ?? null;
}
function vaToOff(pe, va) {
  const s = secOfVa(pe, va);
  if (!s) return -1;
  const off = s.rptr + (va - pe.imageBase - s.vaddr);
  return off >= s.rptr && off < s.rptr + s.rsize ? off : -1;
}
const inImage = (pe, va) => vaToOff(pe, va) >= 0;

/** 读 .rdata 里的 C 字符串。 */
function readCString(buf, off, max = 64) {
  if (off < 0 || off >= buf.length) return null;
  let e = off;
  while (e < buf.length && buf[e] !== 0 && e - off < max) e++;
  if (e >= buf.length) return null;
  return buf.subarray(off, e).toString("latin1");
}

// ───────────────────────── x86 简易解码 ─────────────────────────
// 只为判断「哪些字节是随版本漂移的操作数」，覆盖常见 32 位指令；认不出的指令按 1 字节、无操作数处理。
const PREFIX = new Set([0xf0, 0xf2, 0xf3, 0x66, 0x67, 0x64, 0x65, 0x36, 0x2e, 0x3e, 0x26]);
const MODRM_ONLY = new Set([
  0x00, 0x01, 0x02, 0x03, 0x08, 0x09, 0x0a, 0x0b, 0x10, 0x11, 0x12, 0x13, 0x18, 0x19, 0x1a, 0x1b,
  0x20, 0x21, 0x22, 0x23, 0x28, 0x29, 0x2a, 0x2b, 0x30, 0x31, 0x32, 0x33, 0x38, 0x39, 0x3a, 0x3b,
  0x62, 0x63, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8d, 0x8e, 0x8f,
  0xd0, 0xd1, 0xd2, 0xd3, 0xd8, 0xd9, 0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf, 0xfe, 0xff,
]);
const MODRM_IMM32 = new Set([0x69, 0x81, 0xc7]);
const MODRM_IMM8 = new Set([0x6b, 0x80, 0x83, 0xc0, 0xc1, 0xc6]);
const IMM32 = new Set([0x05, 0x0d, 0x15, 0x1d, 0x25, 0x2d, 0x35, 0x3d, 0x68, 0xa9, 0xb8, 0xb9, 0xba, 0xbb, 0xbc, 0xbd, 0xbe, 0xbf]);
const MOFFS = new Set([0xa0, 0xa1, 0xa2, 0xa3]);
const IMM8 = new Set([
  0x04, 0x0c, 0x14, 0x1c, 0x24, 0x2c, 0x34, 0x3c, 0x6a, 0xa8, 0xb0, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
  0xeb, 0xcd, 0xd4, 0xd5, 0xd6, 0xd7, 0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7,
  ...Array.from({ length: 16 }, (_, i) => 0x70 + i),
]);
const isRel8 = (op) => op === 0xeb || (op >= 0x70 && op <= 0x7f) || (op >= 0xe0 && op <= 0xe3);

/** 从 i 处解码一条指令。返回 {len, opcode, opcodeAt, ops:[{start,size,kind,opcode,reg}]}。 */
function decode1(buf, i, limit) {
  const ops = [];
  let p = i, has66 = false;
  while (p < limit && PREFIX.has(buf[p])) { if (buf[p] === 0x66) has66 = true; p++; }
  if (p >= limit) return { len: Math.max(1, p - i), opcode: -1, opcodeAt: -1, ops };
  const opcodeAt = p;
  const op = buf[p++];
  let immKind = null, imm8 = false, modrm = false;
  if (op === 0x0f) {
    const op2 = p < limit ? buf[p] : -1;
    p++;
    if (op2 >= 0x80 && op2 <= 0x8f) immKind = "rel32";
    else { modrm = true; if (op2 === 0xba) imm8 = true; }
  } else if (MODRM_ONLY.has(op)) modrm = true;
  else if (MODRM_IMM32.has(op)) { modrm = true; immKind = "imm32"; }
  else if (MODRM_IMM8.has(op)) { modrm = true; imm8 = true; }
  else if (op === 0xe8 || op === 0xe9) immKind = "rel32";
  else if (IMM32.has(op)) immKind = "imm32";
  else if (MOFFS.has(op)) immKind = "moffs";
  else if (op === 0xf6 || op === 0xf7) {
    modrm = true;
    const reg = p < limit ? (buf[p] >> 3) & 7 : 0;
    if (reg <= 1) { if (op === 0xf7) immKind = "imm32"; else imm8 = true; }
  } else if (op >= 0xb0 && op <= 0xb7) imm8 = true;
  else if (IMM8.has(op)) imm8 = true;
  else if (op === 0xc2 || op === 0xca) return { len: p - i + 2, opcode: op, opcodeAt, ops };
  else if (op === 0xc8) return { len: p - i + 3, opcode: op, opcodeAt, ops };
  else if (op === 0x9a || op === 0xea) return { len: p - i + 6, opcode: op, opcodeAt, ops };
  const immSize = immKind === "rel32" || immKind === "moffs" ? 4 : has66 ? 2 : 4;
  const base = { opcode: op, opcodeAt };
  if (modrm) {
    if (p >= limit) return { len: p - i, ...base, ops };
    const m = buf[p], mod = m >> 6, rm = m & 7, reg = (m >> 3) & 7;
    let len = 1;
    if (rm === 4 && mod !== 3) len++;
    let dispStart = -1, dispSize = 0;
    if (mod === 1) { dispStart = p + len; dispSize = 1; len++; }
    else if (mod === 2 || (mod === 0 && rm === 5)) { dispStart = p + len; dispSize = 4; len += 4; }
    p += len;
    if (dispSize === 4) ops.push({ start: dispStart, size: 4, kind: op === 0xff ? "mem32" : "disp32", ...base, reg });
    else if (dispSize === 1) ops.push({ start: dispStart, size: 1, kind: "disp8", ...base, reg });
    if (immKind) { ops.push({ start: p, size: immSize, kind: immKind, ...base, reg }); p += immSize; }
    else if (imm8) { ops.push({ start: p, size: 1, kind: isRel8(op) ? "rel8" : "imm8", ...base, reg }); p++; }
  } else if (immKind) { ops.push({ start: p, size: immSize, kind: immKind, ...base }); p += immSize; }
  else if (imm8) { ops.push({ start: p, size: 1, kind: isRel8(op) ? "rel8" : "imm8", ...base }); p++; }
  return { len: p - i, ...base, ops };
}

const opValue = (buf, o) => (o.size === 4 ? buf.readUInt32LE(o.start) : o.size === 2 ? buf.readUInt16LE(o.start) : buf[o.start]);

/** 从 from 线性解码到 to；不能正好落在 to 上（中间夹了数据）时返回 null。 */
function decodeRange(buf, from, to) {
  const ops = [];
  let p = from;
  while (p < to) {
    const d = decode1(buf, p, to + 16);
    if (d.len === 0 || p + d.len > to) return null;
    ops.push(...d.ops);
    p += d.len;
  }
  return ops;
}

/** 从 from 解码到 end（跨过 end 的那条指令整体保留），只收集操作数；用于给一段代码打码。 */
function decodeOps(buf, from, end) {
  const ops = [];
  let p = from;
  while (p < end) {
    const d = decode1(buf, p, end + 16);
    if (d.len === 0) break;
    ops.push(...d.ops);
    p += d.len;
  }
  return ops;
}

/** 函数起点：CC 填充之后的第一个字节。 */
const afterPad = (buf, q) => buf[q] !== 0xcc && buf[q - 1] === 0xcc && buf[q - 2] === 0xcc;

// ───────────────────────── 锚点映射 ─────────────────────────
/** 以 q（函数起点）为锚点：函数头 64 字节，漂移操作数打码。最长实心段太短的不要。 */
function makeAnchor(file, q, hi) {
  if (q < 2 || q + ANCHOR_LEN > hi) return null;
  const buf = file.buf;
  const bytes = Buffer.from(buf.subarray(q, q + ANCHOR_LEN));
  const mask = new Uint8Array(ANCHOR_LEN).fill(1);
  const imgLo = file.pe.imageBase + 0x1000, imgHi = file.pe.imageBase + file.pe.sizeOfImage;
  const ops = decodeOps(buf, q, q + ANCHOR_LEN);
  for (const o of ops) {
    let drift = o.kind === "rel32" || o.kind === "moffs" || o.kind === "mem32" || o.kind === "disp32";
    if (!drift && o.kind === "imm32" && o.size === 4) {
      const v = opValue(buf, o) >>> 0;
      drift = v >= imgLo && v < imgHi;
    }
    if (drift) for (let k = 0; k < o.size && o.start + k < q + ANCHOR_LEN; k++) mask[o.start + k - q] = 0;
  }
  let best = [0, 0], s = 0;
  while (s < mask.length) {
    if (!mask[s]) { s++; continue; }
    let e = s;
    while (e < mask.length && mask[e]) e++;
    if (e - s > best[1] - best[0]) best = [s, e];
    s = e;
  }
  if (best[1] - best[0] < MIN_SOLID) return null;
  return { off: q, bytes, mask, needle: bytes.subarray(best[0], best[1]), needleAt: best[0] };
}

/** 从 off 起找下一个可用锚点（最多往后找 0x8000）。 */
function anchorAfter(file, off, hi) {
  const limit = Math.min(hi - ANCHOR_LEN, off + 0x8000);
  for (let q = Math.max(2, off); q <= limit; q++) {
    if (!afterPad(file.buf, q)) continue;
    const a = makeAnchor(file, q, hi);
    if (a) return a;
  }
  return null;
}

/** 在 buf 的 [lo, hi) 范围内查找 needle 的起始位置。 */
function findIn(buf, needle, lo, hi) {
  if (hi <= lo) return -1;
  const r = buf.subarray(lo, hi + needle.length).indexOf(needle);
  return r === -1 ? -1 : lo + r;
}

/** 打码签名在 [lo, hi) 内的全部命中（返回签名起点）。 */
function maskedFind(buf, lo, hi, a) {
  const hits = [];
  const from = Math.max(lo, 0) + a.needleAt, to = hi - a.bytes.length + a.needleAt;
  for (let p = from; ; ) {
    const r = findIn(buf, a.needle, p, to);
    if (r === -1) break;
    const at = r - a.needleAt;
    let ok = true;
    for (let i = 0; ok && i < a.bytes.length; i++) if (a.mask[i] && buf[at + i] !== a.bytes[i]) ok = false;
    if (ok) hits.push(at);
    p = r + 1;
  }
  return hits;
}

/** 粗扫：按顺序扫一遍旧 .text，用「上一个锚点的位移」预测位置，先在窗口内找，对不上再全段找。 */
function sweep(oldFile, newFile) {
  const ot = textOf(oldFile), nt = textOf(newFile);
  const anchors = [];
  const lost = [];
  let cur = 0, next = ot.lo, guard = 0;
  while (next + ANCHOR_LEN <= ot.hi && guard++ < 100000) {
    const a = anchorAfter(oldFile, next, ot.hi);
    if (!a) { next += SWEEP_STRIDE; continue; }
    next = a.off + SWEEP_STRIDE;
    const lo = Math.max(nt.lo, a.off + cur - SWEEP_WINDOW), hi = Math.min(nt.hi, a.off + cur + SWEEP_WINDOW + ANCHOR_LEN);
    let hits = maskedFind(newFile.buf, lo, hi, a);
    if (!(hits.length === 1 && hits[0] - a.off === cur)) {
      hits = maskedFind(newFile.buf, nt.lo, nt.hi, a);
      // 同一段代码有多份拷贝时按出现次序配对
      if (hits.length > 1) {
        const occ = maskedFind(oldFile.buf, ot.lo, ot.hi, a);
        const k = occ.indexOf(a.off);
        if (k >= 0 && occ.length === hits.length) hits = [hits[k]];
      }
      if (hits.length !== 1) { lost.push(a.off); continue; }
      cur = hits[0] - a.off;
    }
    anchors.push({ oldOff: a.off, newOff: hits[0], delta: cur });
  }
  return { anchors, lost };
}

/** 相邻锚点位移不同 → 中间有断点，二分细化。落不到锚点的区间记为「改动区」。 */
function refine(anchors, oldFile, newFile, minGap = REFINE_GAP) {
  const ot = textOf(oldFile), nt = textOf(newFile);
  const extra = [];
  const changed = [];
  const rec = (a, b) => {
    if (b.oldOff - a.oldOff <= minGap || a.delta === b.delta) return;
    let m = null;
    const mid = (a.oldOff + b.oldOff) >> 1;
    for (const d of [0, 0x40, -0x40, 0x100, -0x100, 0x200, -0x200, 0x400, -0x400, 0x800, -0x800]) {
      const base = mid + d;
      if (base <= a.oldOff + 8 || base >= b.oldOff - 8) continue;
      const cand = anchorAfter(oldFile, base, Math.min(b.oldOff + ANCHOR_LEN, ot.hi));
      if (!cand || cand.off <= a.oldOff || cand.off >= b.oldOff) continue;
      const lo = Math.max(nt.lo, cand.off + Math.min(a.delta, b.delta) - 8);
      const hi = Math.min(nt.hi, cand.off + Math.max(a.delta, b.delta) + 8 + ANCHOR_LEN);
      const hits = maskedFind(newFile.buf, lo, hi, cand);
      if (hits.length !== 1) continue;
      m = { oldOff: cand.off, newOff: hits[0], delta: hits[0] - cand.off };
      break;
    }
    if (!m) { changed.push([a.oldOff, b.oldOff]); return; }
    extra.push(m);
    rec(a, m);
    rec(m, b);
  };
  for (let i = 0; i + 1 < anchors.length; i++) rec(anchors[i], anchors[i + 1]);
  return { extra, changed };
}

function mapAnchors(oldFile, newFile) {
  const { anchors, lost } = sweep(oldFile, newFile);
  const { extra, changed } = refine(anchors, oldFile, newFile);
  const all = [...anchors, ...extra].sort((x, y) => x.oldOff - y.oldOff);
  const runs = [];
  for (const a of all) {
    const last = runs[runs.length - 1];
    if (last && last.delta === a.delta) { last.to = a.oldOff; last.n++; }
    else runs.push({ delta: a.delta, from: a.oldOff, to: a.oldOff, n: 1 });
  }
  const regions = [...changed, ...lost.map((o) => [o, o + SWEEP_STRIDE])].sort((x, y) => x[0] - y[0]);
  return { anchors: all, runs, regions };
}

function siteAnchorRange(anchors, oldOff) {
  let prev = null, next = null;
  for (const a of anchors) {
    if (a.oldOff <= oldOff) prev = a; else { next = a; break; }
  }
  return { prev, next };
}

/** 离某个旧文件偏移最近的锚点位移。 */
function deltaNear(anchors, oldOff) {
  const { prev, next } = siteAnchorRange(anchors, oldOff);
  if (prev && next) return Math.abs(prev.oldOff - oldOff) <= Math.abs(next.oldOff - oldOff) ? prev.delta : next.delta;
  return prev?.delta ?? next?.delta ?? 0;
}

// ───────────────────────── 站点核对 ─────────────────────────
/**
 * 比较旧文件 [a0, a1) 与新文件对应窗口：不在 4 字节操作数里的字节必须相等；
 * 值有变化的 4 字节操作数单独记下（at 为旧文件偏移），交 checkOpChange 核对。
 */
function compareWindow(oldFile, newFile, oldOff, newOff, a0, a1, ops, isOp4) {
  const structural = [];
  const opChanges = [];
  const seen = new Set();
  for (let i = a0; i < a1; i++) {
    const ob = oldFile.buf[i], nb = newFile.buf[newOff + (i - oldOff)];
    if (ob === nb) continue;
    if (!isOp4.has(i)) structural.push({ rel: i - oldOff, o: ob, n: nb });
  }
  for (const o of ops) {
    if (o.size !== 4 || o.start < a0 || o.start + 4 > a1 || seen.has(o.start)) continue;
    seen.add(o.start);
    const ov = oldFile.buf.readUInt32LE(o.start), nv = newFile.buf.readUInt32LE(newOff + (o.start - oldOff));
    if (ov !== nv) opChanges.push({ ...o, at: o.start, old: ov >>> 0, new: nv >>> 0 });
  }
  return { structural, opChanges };
}

const op4Set = (ops) => {
  const s = new Set();
  for (const o of ops) if (o.size === 4) for (let k = 0; k < 4; k++) s.add(o.start + k);
  return s;
};

/** 站点之后：从站点末尾开始逐条解码（边界准确）。 */
function afterWindow(oldFile, newFile, oldOff, newOff) {
  const a0 = oldOff + SITE_LEN, a1 = a0 + AFTER;
  const ops = decodeOps(oldFile.buf, a0, a1);
  return compareWindow(oldFile, newFile, oldOff, newOff, a0, a1, ops, op4Set(ops));
}

/** 向前（地址减小的方向）找最近的函数起点。 */
function functionStartBefore(buf, off, lo) {
  for (let q = off; q - 2 >= lo && off - q < 0x4000; q--) if (afterPad(buf, q)) return q;
  return -1;
}

/**
 * 站点之前：优先从所在函数的起点线性解码过来（指令边界准确）；
 * 找不到这样的起点时，枚举「能让解码正好落在站点开头」的路径，取其 4 字节操作数的并集——
 * 有变化的字节必须落在某条路径的 4 字节操作数里，并且每个操作数都要通过核对，否则算结构差异。
 */
function beforeWindow(oldFile, newFile, oldOff, newOff) {
  const a0 = oldOff - BEFORE, a1 = oldOff;
  const q = functionStartBefore(oldFile.buf, oldOff, textOf(oldFile).lo);
  const exact = q >= 0 ? decodeRange(oldFile.buf, q, oldOff) : null;
  let ops;
  if (exact) ops = exact;
  else {
    const byStart = new Map();
    for (let st = a0; st < oldOff; st++) {
      const o = decodeRange(oldFile.buf, st, oldOff);
      if (o) for (const x of o) if (x.size === 4) byStart.set(x.start, x);
    }
    ops = [...byStart.values()].sort((x, y) => x.start - y.start);
  }
  return { ...compareWindow(oldFile, newFile, oldOff, newOff, a0, a1, ops, op4Set(ops)), exact: !!exact };
}

/** IAT 槽（call/jmp [绝对地址]）里若存的是 IMAGE_IMPORT_BY_NAME 的地址，返回导入名。 */
function importName(file, slotVa) {
  const slot = vaToOff(file.pe, slotVa);
  if (slot < 0) return null;
  const entry = file.buf.readUInt32LE(slot) >>> 0;
  // 文件里的 IAT 槽存的是 RVA（加载时才加上基址）；最高位为 1 的是序号导入，没有名字
  if (entry >>> 31) return null;
  const o = vaToOff(file.pe, entry + file.pe.imageBase);
  if (o < 0) return null;
  const name = readCString(file.buf, o + 2);
  return name && /^[A-Za-z_?@][\w@$?]{0,127}$/.test(name) ? name : null;
}

function sameTargetBytes(oldFile, oVa, newFile, nVa, n = 12) {
  const a = vaToOff(oldFile.pe, oVa), b = vaToOff(newFile.pe, nVa);
  if (a < 0 || b < 0) return false;
  return oldFile.buf.subarray(a, a + n).equals(newFile.buf.subarray(b, b + n));
}

/** 核对一个 4 字节操作数的变化是否合理（delta = 站点在新文件里的位移）。 */
function checkOpChange(oldFile, newFile, oc, anchors, calls, delta) {
  const signed = (v) => (v | 0);
  if (oc.kind === "rel32") {
    const oldT = (offsetToAbs(oldFile.pe, oc.at) + 4 + signed(oc.old)) >>> 0;
    const newT = (offsetToAbs(newFile.pe, oc.at + delta) + 4 + signed(oc.new)) >>> 0;
    calls.push({ oldT, newT });
    return { ok: true, note: `call/jmp ${hex(oldT)}→${hex(newT)}` };
  }
  if (!inImage(oldFile.pe, oc.old)) {
    return oc.old === oc.new ? { ok: true, note: null } : { ok: false, note: `立即数变化 ${hex(oc.old)}→${hex(oc.new)}` };
  }
  const os = secOfVa(oldFile.pe, oc.old), ns = secOfVa(newFile.pe, oc.new);
  if (!ns) return { ok: false, note: `原为地址 ${hex(oc.old)}，新值 ${hex(oc.new)} 不在映像内` };
  if (oc.opcode === 0xff && (oc.reg === 2 || oc.reg === 3)) {
    // call/jmp [绝对地址]：槽地址必须随所在段整体平移。槽里是导入名地址就比名字；
    // 否则槽里存的是函数指针（延迟加载跳板、回调等），要求所指函数在两版里一一对应且函数头一致。
    const oslot = vaToOff(oldFile.pe, oc.old), nslot = vaToOff(newFile.pe, oc.new);
    if (oslot < 0 || nslot < 0) return { ok: false, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)} 不在文件内` };
    const shiftOk = os.name === ns.name && oc.new - oc.old === ns.vaddr - os.vaddr;
    const oval = oldFile.buf.readUInt32LE(oslot) >>> 0, nval = newFile.buf.readUInt32LE(nslot) >>> 0;
    const on = importName(oldFile, oc.old), nn = importName(newFile, oc.new);
    if (on || nn) {
      if (shiftOk && on && nn && on === nn) return { ok: true, note: `导入 ${on}` };
      return { ok: false, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)}：导入名 ${on}→${nn}` };
    }
    if (oval === nval) return shiftOk ? { ok: true, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)}（内容不变）` } : { ok: false, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)} 未随段平移` };
    const ooff = vaToOff(oldFile.pe, oval), noff = vaToOff(newFile.pe, nval);
    if (ooff < 0 || noff < 0) return { ok: false, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)}：槽内 ${hex(oval)}→${hex(nval)} 不是映像内地址` };
    const expect = (oval + deltaNear(anchors, ooff)) >>> 0;
    const fnOk = secOfVa(oldFile.pe, oval)?.name === secOfVa(newFile.pe, nval)?.name && nval === expect
      && functionSignature(oldFile.buf, ooff) === functionSignature(newFile.buf, noff);
    return shiftOk && fnOk
      ? { ok: true, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)}（所指 ${hex(oval)}→${hex(nval)}）` }
      : { ok: false, note: `间接调用槽 ${hex(oc.old)}→${hex(oc.new)} 对不上：槽内 ${hex(oval)}→${hex(nval)}，按锚点应为 ${hex(expect)}` };
  }
  if (os.name === ".text") {
    const expect = (oc.old + deltaNear(anchors, vaToOff(oldFile.pe, oc.old))) >>> 0;
    return oc.new === expect ? { ok: true, note: `代码地址 ${hex(oc.old)}→${hex(oc.new)}` } : { ok: false, note: `代码地址 ${hex(oc.old)}→${hex(oc.new)}，按锚点应为 ${hex(expect)}` };
  }
  if (ns.name !== os.name) return { ok: false, note: `地址从 ${os.name} 变到 ${ns.name}` };
  if (sameTargetBytes(oldFile, oc.old, newFile, oc.new)) return { ok: true, note: `数据地址 ${hex(oc.old)}→${hex(oc.new)}` };
  // 目标内容不同：若两边都是字符串，按字符串比
  const os_ = readCString(oldFile.buf, vaToOff(oldFile.pe, oc.old)), ns_ = readCString(newFile.buf, vaToOff(newFile.pe, oc.new));
  if (os_ && ns_ && os_ === ns_) return { ok: true, note: `字符串 "${os_}"` };
  return { ok: false, note: `数据地址 ${hex(oc.old)}→${hex(oc.new)}，但目标内容不同` };
}

/** 站点指令签名：站点起 15 字节，站点自身的 imm32（仅字体站点）与之后的 4 字节操作数作为通配。 */
function siteSignature(oldFile, s, wildSelf) {
  const n = 15;
  const bytes = Buffer.from(oldFile.buf.subarray(s.off, s.off + n));
  const mask = new Uint8Array(n).fill(1);
  if (wildSelf) for (let i = 1; i <= 4; i++) mask[i] = 0;
  for (const o of decodeOps(oldFile.buf, s.off + SITE_LEN, s.off + n)) {
    if (o.size === 4) for (let k = 0; k < o.size; k++) if (o.start + k - s.off < n) mask[o.start + k - s.off] = 0;
  }
  let best = [0, 0], st = 0;
  while (st < n) {
    if (!mask[st]) { st++; continue; }
    let e = st;
    while (e < n && mask[e]) e++;
    if (e - st > best[1] - best[0]) best = [st, e];
    st = e;
  }
  return { bytes, mask, needle: bytes.subarray(best[0], best[1]), needleAt: best[0] };
}

function hexdump(tag, buf, from, to, mark = -1) {
  const lines = [`    ${tag}`];
  for (let a = from; a < to; a += 16) {
    let line = `      ${h32(a)}: `;
    for (let i = a; i < a + 16; i++) line += i < to ? buf[i].toString(16).padStart(2, "0") + " " : "   ";
    lines.push(line + (mark >= a && mark < a + 16 ? ` ← ${h32(mark)}` : ""));
  }
  console.log(lines.join("\n"));
}

/** 在新文件某个偏移处核对一个站点；返回 null 表示这里根本不是该站点。 */
function analyzeAt(oldFile, newFile, s, nOff, anchors, calls) {
  if (nOff < 0 || nOff + SITE_LEN > newFile.buf.length) return null;
  if (newFile.buf[nOff] !== 0x68) return null;
  const oldTarget = oldFile.buf.readUInt32LE(s.off + 1) >>> 0, newTarget = newFile.buf.readUInt32LE(nOff + 1) >>> 0;
  let fromOk, note = null;
  if (s.isFont) {
    const os = readCString(oldFile.buf, vaToOff(oldFile.pe, oldTarget)), ns = readCString(newFile.buf, vaToOff(newFile.pe, newTarget));
    fromOk = os != null && os === ns;
    note = `"${os}"→"${ns}"`;
  } else {
    fromOk = oldTarget === newTarget;
    note = hex(newTarget);
  }
  const aw = afterWindow(oldFile, newFile, s.off, nOff);
  const bw = beforeWindow(oldFile, newFile, s.off, nOff);
  const structural = [...bw.structural, ...aw.structural];
  const opNotes = [];
  const badNotes = [];
  let opsOk = true;
  for (const oc of [...bw.opChanges, ...aw.opChanges]) {
    const r = checkOpChange(oldFile, newFile, oc, anchors, calls, nOff - s.off);
    if (!r.ok) { opsOk = false; if (r.note) badNotes.push(r.note); }
    if (r.note) opNotes.push(r.note);
  }
  const ok = fromOk && structural.length === 0 && opsOk;
  return { nOff, delta: nOff - s.off, oldTarget, newTarget, fromOk, note, structural, opNotes, badNotes, opsOk, ok };
}

function relocateGroup(tag, oldFile, newFile, sites, opts = {}) {
  console.log(`\n${"=".repeat(78)}\n${tag}\n${"=".repeat(78)}`);
  const mapped = opts.raw ? null : mapAnchors(oldFile, newFile);
  const anchors = mapped?.anchors ?? [];
  if (mapped) {
    const { runs, regions } = mapped;
    console.log(`锚点 ${anchors.length} 个；位移分段 ${runs.length} 段：`);
    for (const r of runs.slice(0, 60)) console.log(`  旧 ${h32(r.from)}–${h32(r.to)}  Δ=${r.delta >= 0 ? "+" : ""}${r.delta}  ×${r.n}`);
    if (runs.length > 60) console.log(`  …（其余 ${runs.length - 60} 段略）`);
    if (regions.length) console.log(`代码有改动、锚点对不上的区间 ${regions.length} 个（首个 ${h32(regions[0][0])}–${h32(regions[0][1])}）`);
  }
  const text = textOf(newFile);
  const calls = [];
  const rows = [];
  for (const s of sites) {
    let row = null, how = "";
    if (opts.raw) {
      // 原始字节模式（SciLexer.dll）：只认「原位」—— 站点的原始字节一致，且前后各 32 字节也相同。
      // 只比站点那几个字节不够：万一 DLL 重排过，同偏移上碰巧是同样的字节也会被当成没变。
      const size = s.from.length, ctx = 32;
      const same = newFile.buf.subarray(s.off, s.off + size).equals(Buffer.from(s.from));
      const ctxSame = newFile.buf.subarray(s.off - ctx, s.off).equals(oldFile.buf.subarray(s.off - ctx, s.off)) &&
        newFile.buf.subarray(s.off + size, s.off + size + ctx).equals(oldFile.buf.subarray(s.off + size, s.off + size + ctx));
      row = {
        nOff: s.off, delta: 0, ok: same && ctxSame, structural: [], badNotes: [],
        note: same ? (ctxSame ? "原位：原始字节一致，前后各 32 字节相同" : "原始字节一致，但前后代码变了") : "原始字节不同",
      };
      if (row.ok) how = "原位";
    } else {
      const range = siteAnchorRange(anchors, s.off);
      const cands = [...new Set([range.prev?.delta, range.next?.delta].filter((d) => d != null))];
      for (const d of cands) {
        const r = analyzeAt(oldFile, newFile, s, s.off + d, anchors, calls);
        if (!r) continue;
        if (r.ok) { row = r; how = "锚点"; break; }
        if (!row || r.fromOk) row = r;
      }
      if (!row?.ok) {
        // 签名重搜：按与预测位置的距离取最近的合法命中
        const pred = deltaNear(anchors, s.off);
        const hits = maskedFind(newFile.buf, text.lo, text.hi, siteSignature(oldFile, s, !!s.isFont))
          .map((at) => ({ at, r: analyzeAt(oldFile, newFile, s, at, anchors, []) }))
          .filter((h) => h.r && h.r.ok)
          .sort((a, b) => Math.abs(a.r.delta - pred) - Math.abs(b.r.delta - pred));
        if (hits.length) { row = hits[0].r; how = `签名(${hits.length} 处命中)`; analyzeAt(oldFile, newFile, s, hits[0].at, anchors, calls); }
      }
    }
    const ok = !!row?.ok;
    const newOff = row ? row.nOff : null;
    rows.push({
      key: s.key, oldOff: s.off, newOff, oldVa: offsetToAbs(oldFile.pe, s.off), newVa: newOff == null ? null : offsetToAbs(newFile.pe, newOff),
      delta: row ? row.delta : null, how, newTarget: row?.newTarget ?? null, ok,
    });
    console.log(`  ${ok ? "[OK]" : "[??]"} ${String(s.key).padEnd(12)} ${h32(s.off)} → ${row ? `${h32(row.nOff)}  Δ=${row.delta >= 0 ? "+" : ""}${row.delta}` : "未找到"}  [${how || "-"}]  ${row?.note ?? ""}`);
    if (!ok && row) {
      if (!row.fromOk) console.log(`      立即数/字符串不符`);
      for (const d of row.structural.slice(0, 8)) console.log(`      结构差异 @${d.rel >= 0 ? "+" : ""}${d.rel}: ${d.o.toString(16)} → ${d.n.toString(16)}`);
      for (const n of row.badNotes.slice(0, 8)) console.log(`      操作数存疑: ${n}`);
    }
    if (DUMP.has(s.key) || DUMP.has("*")) {
      const from = (s.off - 48) & ~0xf, to = s.off + 64;
      hexdump(`旧 @${h32(s.off)}`, oldFile.buf, from, to, s.off);
      if (row) hexdump(`新 @${h32(row.nOff)}`, newFile.buf, (row.nOff - 48) & ~0xf, row.nOff + 64, row.nOff);
    }
  }
  // call 目标对应关系：每个旧目标只能对应一个新目标，且函数体一致
  let bad = rows.filter((r) => !r.ok).length;
  if (calls.length) {
    const map = new Map();
    for (const c of calls) {
      if (!map.has(c.oldT)) map.set(c.oldT, new Set());
      map.get(c.oldT).add(c.newT);
    }
    const lines = [];
    let callBad = 0;
    for (const [o, set] of [...map].sort((x, y) => x[0] - y[0])) {
      const one = set.size === 1;
      const nT = one ? [...set][0] : null;
      let same = false;
      if (one) {
        const a = vaToOff(oldFile.pe, o), b = vaToOff(newFile.pe, nT);
        if (a >= 0 && b >= 0) same = functionSignature(oldFile.buf, a) === functionSignature(newFile.buf, b);
      }
      if (!one || !same) { callBad++; lines.push(`    ${hex(o)} → ${[...set].map(hex).join("/")}  ${one ? "函数体不同！" : "多值！"}  ×${calls.filter((c) => c.oldT === o).length}`); }
    }
    console.log(`  call/jmp 目标 ${map.size} 个（共 ${calls.length} 处引用）：${callBad ? `${callBad} 个存疑` : "全部一一对应、函数头一致"}`);
    if (callBad) console.log(lines.join("\n"));
    bad += callBad;
  }
  console.log(`\n合计 ${sites.length} 处：${rows.filter((r) => r.ok).length} 处通过核对，${rows.filter((r) => !r.ok).length} 处需人工确认。`);
  return { rows, bad };
}

/** 函数开头 64 字节的结构签名（操作数打码后的十六进制）。 */
function functionSignature(buf, off) {
  let out = "";
  const end = off + 64;
  const ops = decodeOps(buf, off, end);
  for (let i = off; i < end; i++) {
    const isOp = ops.some((o) => i >= o.start && i < o.start + o.size);
    out += isOp ? ".." : buf[i].toString(16).padStart(2, "0");
  }
  return out;
}

const oldExe = load(oldExePath), newExe = load(newExePath);
const oldDll = load(oldDllPath), newDll = load(newDllPath);
printSections("旧 exe", oldExe); printSections("新 exe", newExe);
printSections("旧 DLL", oldDll); printSections("新 DLL", newDll);

const fonts = relocateGroup("字体站点（exe）", oldExe, newExe, SITES.map((s) => ({ ...s, isFont: true })));
const colors = relocateGroup("配色站点（exe）", oldExe, newExe, COLOR_SITES);
const dll = relocateGroup("SciLexer.dll 站点", oldDll, newDll, DLL_SITES, { raw: true });

if (jsonPath) {
  fs.writeFileSync(jsonPath, JSON.stringify({ fonts: fonts.rows, colors: colors.rows, dll: dll.rows }, null, 2));
  console.log(`\n映射结果已写入 ${jsonPath}`);
}
process.exit(fonts.bad + colors.bad + dll.bad === 0 ? 0 : 1);
