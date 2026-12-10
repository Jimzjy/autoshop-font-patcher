#!/usr/bin/env node
/**
 * 找可写空闲区（落点）：AutoShop.exe 的 .rdata 里一段可以存放自定义字体名的零字节区。
 *
 * 用法：
 *   node scripts/find-slot.mjs <exe> --ref <旧版exe> --ref-slot <旧落点文件偏移> [--capacity 60]
 *   node scripts/find-slot.mjs <exe> [--capacity 60] [--all]
 *
 *   带 --ref：先按旧落点前后的字节在新 exe 里找到同一段数据（语义位置与旧版相同，优先采用），
 *             再列出全部候选。
 *
 * 候选必须同时满足：
 *   ① 在 .rdata 的 VirtSize 之内（加载后才会进内存）
 *   ② 整段是连续零字节，长度 ≥ capacity
 *   ③ 全文件任何位置（代码、数据、资源）都没有 4 字节小端值落在该区间内 —— 没有任何指令或指针引用它
 *
 * 只读，不修改任何文件。scanZeroRuns / locateByRef 供 scripts/apply-reloc.mjs 复用。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePe, offsetToAbs } from "../lib/pe.mjs";

const h = (v) => "0x" + v.toString(16);

/** 全文件每个字节位置上的 4 字节小端值，落在 [lo, hi) 内的（升序去重）。 */
function pointersInto(buf, lo, hi) {
  let n = 0;
  for (let i = 0; i + 4 <= buf.length; i++) { const v = buf.readUInt32LE(i); if (v >= lo && v < hi) n++; }
  const arr = new Uint32Array(n);
  let k = 0;
  for (let i = 0; i + 4 <= buf.length; i++) { const v = buf.readUInt32LE(i); if (v >= lo && v < hi) arr[k++] = v; }
  arr.sort();
  let w = 0;
  for (let i = 0; i < arr.length; i++) if (i === 0 || arr[i] !== arr[w - 1]) arr[w++] = arr[i];
  return arr.subarray(0, w);
}

function countRefs(ptrs, va, len) {
  let a = 0, b = ptrs.length;
  while (a < b) { const m = (a + b) >> 1; if (ptrs[m] < va) a = m + 1; else b = m; }
  let e = a;
  while (e < ptrs.length && ptrs[e] < va + len) e++;
  return e - a;
}

/**
 * 枚举 .rdata 可加载范围内长度 ≥ minRun 的连续零字节段，并统计每段被多少个不同的 4 字节值引用。
 * @returns {{s:number, e:number, len:number, va:number, refs:number}[]} s/e 为文件偏移
 */
export function scanZeroRuns(buf, { minRun = 60 } = {}) {
  const pe = parsePe(buf);
  const rd = pe.secs.find((s) => s.name === ".rdata");
  if (!rd) throw new Error("没有 .rdata 段");
  const lo = rd.rptr, hi = Math.min(rd.rptr + rd.vsize, rd.rptr + rd.rsize, buf.length);
  const ptrs = pointersInto(buf, offsetToAbs(pe, lo), offsetToAbs(pe, hi));
  const out = [];
  for (let i = lo; i < hi;) {
    if (buf[i] !== 0) { i++; continue; }
    let e = i;
    while (e < hi && buf[e] === 0) e++;
    if (e - i >= minRun) {
      const va = offsetToAbs(pe, i);
      out.push({ s: i, e, len: e - i, va, refs: countRefs(ptrs, va, e - i) });
    }
    i = e;
  }
  return out;
}

/**
 * 按旧落点定位新文件里的同一处：旧落点之后 capacity 字节起的那段字节在新文件里必须唯一命中，
 * 其与「之前 24 字节」命中处之间的空隙即候选。返回 { s, e } 或 null。
 */
export function locateByRef(buf, oldBuf, refSlot, capacity) {
  const after = oldBuf.subarray(refSlot + capacity, refSlot + capacity + 24);
  const before = oldBuf.subarray(refSlot - 24, refSlot);
  const findAll = (needle, limit = 8) => { const hits = []; for (let at = buf.indexOf(needle); at >= 0 && hits.length < limit; at = buf.indexOf(needle, at + 1)) hits.push(at); return hits; };
  const ha = findAll(after), hb = findAll(before);
  if (ha.length !== 1 || hb.length !== 1) return null;
  return { s: hb[0] + before.length, e: ha[0] };
}

function main() {
  const args = process.argv.slice(2);
  const opt = { capacity: 60, all: false, ref: null, refSlot: null };
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--ref") opt.ref = args[++i];
    else if (a === "--ref-slot") opt.refSlot = parseInt(args[++i], 16);
    else if (a === "--capacity") opt.capacity = parseInt(args[++i], 10);
    else if (a === "--all") opt.all = true;
    else pos.push(a);
  }
  if (pos.length !== 1) { console.error("用法：node scripts/find-slot.mjs <exe> [--ref <旧exe> --ref-slot <旧偏移hex>] [--capacity 60] [--all]"); process.exit(2); }
  const buf = fs.readFileSync(pos[0]);
  const runs = scanZeroRuns(buf, { minRun: opt.capacity });
  const pe = parsePe(buf), rd = pe.secs.find((s) => s.name === ".rdata");

  console.log(`文件 ${pos[0]}（${buf.length} 字节）`);
  console.log(`.rdata  rptr=${h(rd.rptr)} vsize=${h(rd.vsize)} rsize=${h(rd.rsize)}`);
  console.log(`长度 ≥ ${opt.capacity} 的零字节段 ${runs.length} 段：无引用 ${runs.filter((r) => r.refs === 0).length} 段\n`);

  let ref = null;
  if (opt.ref) {
    ref = locateByRef(buf, fs.readFileSync(opt.ref), opt.refSlot, opt.capacity);
    console.log(`旧落点 ${h(opt.refSlot)} 按前后字节定位到新文件：${ref ? `${h(ref.s)}–${h(ref.e)}（${ref.e - ref.s} 字节）` : "无法唯一定位"}`);
    if (ref) {
      for (let a = ref.s; a < ref.e; a += 16) console.log(`    ${h(a)}: ` + buf.subarray(a, Math.min(a + 16, ref.e)).toString("hex").replace(/(..)/g, "$1 "));
    }
    console.log("");
  }
  const sorted = runs.slice().sort((a, b) => a.refs - b.refs || b.len - a.len);
  for (const r of sorted.slice(0, 40)) {
    console.log(`${r.refs === 0 ? "可用" : "有引用"}  ${h(r.s)}–${h(r.e)}  长 ${r.len}  VA ${h(r.va)}  段内偏移 ${h(r.s - rd.rptr)}  引用值 ${r.refs} 个` +
      (ref && r.s === ref.s && r.e === ref.e ? "  ← 与旧落点同一处" : ""));
    if (opt.all || sorted.length <= 12) console.log(`      前: ${buf.subarray(Math.max(0, r.s - 12), r.s).toString("hex")}   后: ${buf.subarray(r.e, r.e + 12).toString("hex")}`);
  }
  if (sorted.length > 40 && !opt.all) console.log("…（--all 查看全部）");
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href) main();
