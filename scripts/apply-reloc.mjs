#!/usr/bin/env node
/**
 * 换表：把 scripts/relocate.mjs 核对通过的映射（它的 --json 输出）写回源码里的站点表。
 * 这是 AutoShop 升级后适配新版的收尾一步，完整流程见 README「适配新版 AutoShop」。
 *
 * 用法：
 *   node scripts/apply-reloc.mjs --map <relocate.json> --old <旧版exe> --new <新版exe> --version V4.12.0.3 [--dry]
 *
 * 改动范围（只改数值，不动表结构与注释）：
 *   lib/patch.mjs      SUPPORTED_VERSION、KNOWN_BUILDS（没有这个构建就补一行）、
 *                      BUILTIN_FONTS 的 addr、SLOT 的 off、SITES 的 off/va/from
 *   lib/theme.mjs      COLOR_SITES 的 off
 *   lib/scilexer.mjs   DLL 站点的 off（仅当映射里 DLL 站点有位移）
 *
 * 安全闸（任何一条不过就整体放弃，一个文件都不写）：
 *   - 映射里每一行都必须是 relocate.mjs 自动核对通过的（ok=true 且 how 非空）
 *   - 映射的 key 集合与源码里的站点表完全一致，每个 key 在源码里恰好命中一行
 *   - 行内旧值必须等于映射记录的旧值（拿错映射、或映射与源码不是同一版会被拦下）
 *   - 内置字体的新地址、落点的新偏移在新 exe 里重新核实一遍
 * --dry 只打印将要做的改动。写完后会列出注释里残留的旧地址（要手工改）。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SITES, BUILTIN_FONTS, SLOT } from "../lib/patch.mjs";
import { COLOR_SITES } from "../lib/theme.mjs";
import { DLL_SITES } from "../lib/scilexer.mjs";
import { parsePe, offsetToAbs, isLoadable, peTimestamp } from "../lib/pe.mjs";
import { scanZeroRuns, locateByRef } from "./find-slot.mjs";
import { findCStrings } from "./find-strings.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const P = (...a) => path.join(ROOT, ...a);
const H = (v) => "0x" + v.toString(16);
const log = console.log;

function parseArgs() {
  const o = { map: null, old: null, new: null, version: null, dry: false };
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--map") o.map = a[++i];
    else if (a[i] === "--old") o.old = a[++i];
    else if (a[i] === "--new") o.new = a[++i];
    else if (a[i] === "--version") o.version = a[++i];
    else if (a[i] === "--dry") o.dry = true;
    else { console.error("不认识的参数：" + a[i]); process.exit(2); }
  }
  if (!o.map || !o.old || !o.new || !o.version) {
    console.error("用法：node scripts/apply-reloc.mjs --map <relocate.json> --old <旧版exe> --new <新版exe> --version <版本号> [--dry]");
    process.exit(2);
  }
  return o;
}

/** 一个源码文件的行级改写器：按「含某片段的唯一一行」定位，只替换行内某个字段的数值。 */
class Source {
  constructor(rel) {
    this.rel = rel;
    this.file = P(rel);
    this.lines = fs.readFileSync(this.file, "utf8").split("\n");
    this.edits = 0;
  }
  indexOf(snippet) {
    const hits = this.lines.map((l, i) => (l.includes(snippet) ? i : -1)).filter((i) => i >= 0);
    if (hits.length !== 1) throw new Error(`${this.rel}：含「${snippet}」的行有 ${hits.length} 处，应恰好 1 处`);
    return hits[0];
  }
  /** 把该行里 `field: 0x旧值` 换成新值；保留原字面量的位数与前导零（minWidth：至少这么多位）。 */
  hex(snippet, field, oldVal, newVal, minWidth = 0) {
    const i = this.indexOf(snippet);
    const re = new RegExp(`\\b${field}:(\\s*)0x([0-9a-fA-F]+)`, "g");
    const hits = [...this.lines[i].matchAll(re)];
    if (hits.length !== 1) throw new Error(`${this.rel}：「${snippet}」所在行的 ${field}: 0x… 有 ${hits.length} 处，应恰好 1 处`);
    const digits = hits[0][2];
    if (parseInt(digits, 16) !== oldVal) {
      throw new Error(`${this.rel}：「${snippet}」的 ${field} 现为 0x${digits}，映射记录的旧值是 ${H(oldVal)} —— 映射与源码不是同一版`);
    }
    const lit = "0x" + newVal.toString(16).padStart(Math.max(digits.length, minWidth), "0");
    this.lines[i] = this.lines[i].replace(re, (_m, sp) => `${field}:${sp}${lit}`);
    this.edits++;
    log(`  ${this.rel}  ${snippet.padEnd(34)} ${field.padEnd(4)} 0x${digits}  →  ${lit}`);
  }
  /** 把该行里的一段原文换掉（必须恰好出现一次）。 */
  text(snippet, from, to) {
    const i = this.indexOf(snippet);
    if (this.lines[i].split(from).length !== 2) throw new Error(`${this.rel}：「${snippet}」所在行里「${from}」不是恰好出现一次`);
    this.lines[i] = this.lines[i].replace(from, to);
    this.edits++;
    log(`  ${this.rel}  ${snippet.padEnd(34)}      ${from}  →  ${to}`);
  }
  /** 在 open 行与紧随的 `];` 之间补一行（已存在同样的行则不重复加）。 */
  insertBeforeClose(open, line) {
    const i = this.indexOf(open);
    let j = i;
    while (j < this.lines.length && !/^\];?\s*$/.test(this.lines[j])) j++;
    if (j >= this.lines.length) throw new Error(`${this.rel}：${open} 之后找不到结束的 ];`);
    const want = line.replace(/,\s*$/, "");
    for (let k = i + 1; k < j; k++) if (this.lines[k].replace(/,\s*$/, "").trim() === want.trim()) return false;
    this.lines.splice(j, 0, line);
    this.edits++;
    log(`  ${this.rel}  补一行：${line.trim()}`);
    return true;
  }
  save() { if (this.edits) fs.writeFileSync(this.file, this.lines.join("\n")); }
}

const absToOffset = (pe, va) => {
  const s = pe.secs.find((x) => va - pe.imageBase >= x.vaddr && va - pe.imageBase < x.vaddr + x.rsize);
  return s ? s.rptr + (va - pe.imageBase - s.vaddr) : null;
};
const cStringAt = (buf, off, max = 64) => {
  let e = off;
  while (e < buf.length && buf[e] !== 0 && e - off < max) e++;
  return buf.subarray(off, e).toString("latin1");
};

function main() {
  const opt = parseArgs();
  const map = JSON.parse(fs.readFileSync(opt.map, "utf8").replace(/^\uFEFF/, ""));
  const ob = fs.readFileSync(opt.old), nb = fs.readFileSync(opt.new);
  const pe = parsePe(nb);

  // ---- 1. 映射本身必须全部是自动核对通过的 ----
  const groups = [["fonts", SITES], ["colors", COLOR_SITES], ["dll", DLL_SITES]];
  for (const [g, table] of groups) {
    const rows = map[g] || [];
    const keys = new Set(table.map((s) => s.key));
    const rowKeys = new Set(rows.map((r) => r.key));
    const missing = [...keys].filter((k) => !rowKeys.has(k)), extra = [...rowKeys].filter((k) => !keys.has(k));
    if (missing.length || extra.length || rows.length !== table.length) {
      throw new Error(`映射 ${g} 组与源码站点表对不上：缺 ${missing.join(",") || "无"}；多 ${extra.join(",") || "无"}`);
    }
    const bad = rows.filter((r) => !r.ok || !r.how);
    if (bad.length) throw new Error(`映射 ${g} 组里有 ${bad.length} 行不是自动核对通过的，先回去处理 relocate 的报告：${bad.map((r) => r.key).join(", ")}`);
  }

  // ---- 2. 是否已经换过 ----
  const byKey = (g) => new Map(map[g].map((r) => [r.key, r]));
  const fMap = byKey("fonts"), cMap = byKey("colors"), dMap = byKey("dll");
  const current = SITES.every((s) => fMap.get(s.key).newOff === s.off) && COLOR_SITES.every((s) => cMap.get(s.key).newOff === s.off) &&
    DLL_SITES.every((s) => dMap.get(s.key).newOff === s.off);
  if (current) { log("源码里的站点表已经是这份映射换过的值，无需重复换表。"); return; }

  // ---- 3. 重新核实内置字体的新地址 ----
  const newAddr = new Map();
  for (const f of BUILTIN_FONTS) {
    const pushed = map.fonts.filter((r) => r.oldTarget === f.addr);
    let addr;
    if (pushed.length) {
      const set = new Set(pushed.map((r) => r.newTarget));
      if (set.size !== 1) throw new Error(`字体 ${f.name} 的多个站点映射到了不同地址：${[...set].map(H).join(", ")}`);
      addr = pushed[0].newTarget;
    } else {
      const hits = findCStrings(nb, f.name).filter((x) => x.loadable && x.refs > 0);
      if (hits.length !== 1) throw new Error(`新 exe 里「${f.name}」有 ${hits.length} 处被引用的完整字符串（应恰好 1 处），需人工确认地址`);
      addr = hits[0].va;
    }
    const off = absToOffset(pe, addr);
    if (off == null || cStringAt(nb, off) !== f.name) throw new Error(`新 exe 的 ${H(addr)} 处不是字符串「${f.name}」`);
    if (cStringAt(ob, absToOffset(parsePe(ob), f.addr)) !== f.name) throw new Error("旧 exe 里的字体名与站点表对不上");
    newAddr.set(f.name, addr);
  }

  // ---- 4. 重新核实落点的新偏移 ----
  const free = scanZeroRuns(nb, { minRun: SLOT.capacity }).filter((r) => r.refs === 0 && isLoadable(pe, r.s) && isLoadable(pe, r.e - 1));
  const ref = locateByRef(nb, ob, SLOT.off, SLOT.capacity);
  let slot = free.find((r) => ref && r.s === ref.s && r.e === ref.e);
  if (!slot && free.length === 1) slot = free[0];
  if (!slot) {
    throw new Error(`新 exe 里定不了落点：无引用零字节段 ${free.length} 个（${free.map((r) => `${H(r.s)}+${r.len}`).join(", ")}），` +
      `按旧落点前后字节${ref ? `定位到 ${H(ref.s)}–${H(ref.e)}` : "没定位到"} —— 需人工确认后改 scripts/find-slot.mjs 的结论`);
  }
  const ts = peTimestamp(nb);
  log(`新版 exe：${nb.length} 字节，TimeDateStamp ${H(ts)}（链接于 ${new Date(ts * 1000).toISOString().slice(0, 10)}）`);
  log(`内置字体新地址：${[...newAddr].map(([n, a]) => `${n}=${H(a)}`).join("  ")}`);
  log(`落点：${H(slot.s)}–${H(slot.e)}（${slot.len} 字节，VA ${H(offsetToAbs(pe, slot.s))}，无引用）${ref && slot.s === ref.s ? "，与旧落点同一处" : ""}\n`);

  // ---- 5. 逐项改写（先全部算完再落盘）----
  const patchSrc = new Source("lib/patch.mjs");
  const themeSrc = new Source("lib/theme.mjs");
  const scilexerSrc = new Source("lib/scilexer.mjs");
  const oldVals = new Set();
  log("改动：");
  patchSrc.text("export const SUPPORTED_VERSION = ", /"(V[0-9.]+)"/.exec(patchSrc.lines[patchSrc.indexOf("export const SUPPORTED_VERSION = ")])[0], `"${opt.version}"`);
  patchSrc.insertBeforeClose("export const KNOWN_BUILDS = [",
    `  { version: "${opt.version}", size: ${nb.length}, timestamp: 0x${ts.toString(16)} },`);
  for (const f of BUILTIN_FONTS) { oldVals.add(f.addr); patchSrc.hex(`name: "${f.name}"`, "addr", f.addr, newAddr.get(f.name)); }
  oldVals.add(SLOT.off);
  patchSrc.hex("export const SLOT = {", "off", SLOT.off, slot.s);
  const vaFixed = [];
  for (const s of SITES) {
    const r = fMap.get(s.key);
    if (s.off !== r.oldOff) throw new Error(`站点 ${s.key} 的源码值与映射的旧值不一致`);
    if (r.newVa !== offsetToAbs(pe, r.newOff)) throw new Error(`站点 ${s.key}：映射记的新 VA（${H(r.newVa)}）与按新偏移算出的（${H(offsetToAbs(pe, r.newOff))}）不一致`);
    // va 只用于展示，按偏移换算即得。旧表里手抄的 va 写错时（偏移没错）不拦，直接写对的值。
    if (s.va !== r.oldVa) vaFixed.push(`${s.key}  0x${s.va.toString(16)}（实为 ${H(r.oldVa)}）→ ${H(r.newVa)}`);
    const sameFont = cStringAt(ob, absToOffset(parsePe(ob), s.from)) === cStringAt(nb, absToOffset(pe, r.newTarget));
    if (!sameFont) throw new Error(`站点 ${s.key}：新旧两边压入的字体名不是同一个`);
    oldVals.add(s.off); oldVals.add(s.va); oldVals.add(s.from);
    patchSrc.hex(`key: "${s.key}"`, "off", s.off, r.newOff);
    patchSrc.hex(`key: "${s.key}"`, "va", s.va, r.newVa, 7);
    patchSrc.hex(`key: "${s.key}"`, "from", s.from, r.newTarget);
  }
  for (const s of COLOR_SITES) {
    const r = cMap.get(s.key);
    if (s.off !== r.oldOff) throw new Error(`配色站点 ${s.key} 的源码值与映射的旧值不一致`);
    if (r.newTarget !== s.from) throw new Error(`配色站点 ${s.key}：映射说原始立即数变了（${H(s.from)} → ${H(r.newTarget)}），这不是单纯换地址，需人工处理`);
    oldVals.add(s.off);
    themeSrc.hex(`key: "${s.key}"`, "off", s.off, r.newOff);
  }
  if (map.dll.some((r) => r.newOff !== r.oldOff)) {
    for (const s of DLL_SITES) {
      const r = dMap.get(s.key);
      if (s.off !== r.oldOff) throw new Error(`DLL 站点 ${s.key} 的源码值与映射的旧值不一致`);
      oldVals.add(s.off);
      scilexerSrc.hex(`key: "${s.key}"`, "off", s.off, r.newOff);
    }
  } else {
    log("  lib/scilexer.mjs  DLL 站点无位移，不改");
  }

  // ---- 6. 注释里残留的旧地址（只提示）----
  const stale = [];
  for (const src of [patchSrc, themeSrc, scilexerSrc]) {
    src.lines.forEach((l, i) => {
      const c = l.includes("//") ? l.slice(l.indexOf("//")) : (/^\s*(\/\*\*?|\*)/.test(l) ? l : "");
      for (const m of c.matchAll(/0x[0-9a-fA-F]{5,}/g)) {
        if (oldVals.has(parseInt(m[0], 16))) stale.push(`${src.rel}:${i + 1}  ${m[0]}  ${l.trim().slice(0, 90)}`);
      }
    });
  }

  if (opt.dry) { log("\n--dry：以上改动未写入。"); }
  else { patchSrc.save(); themeSrc.save(); scilexerSrc.save(); log(`\n已写入 ${patchSrc.edits + themeSrc.edits + scilexerSrc.edits} 处改动。`); }

  if (stale.length) {
    log(`\n注释里还有 ${stale.length} 处旧地址要手工改（脚本只改表里的数值）：`);
    for (const s of stale) log("  " + s);
  }
  if (vaFixed.length && !opt.dry) {
    log(`\n旧表里有 ${vaFixed.length} 行的 va 写错了（只用于展示，偏移没错），已按偏移换算改正：`);
    for (const s of vaFixed) log("  " + s);
  }
  log("\n接下来：");
  log("  1) 按上面的清单改掉注释里的旧地址");
  log("  2) 对着新版 exe 的副本跑自检：  $env:AUTOSHOP_EXE='<新版exe副本>'; node scripts/selftest.mjs");
  log("  3) 更新 README / docs 里的版本号与地址");
}

try { main(); } catch (e) {
  console.error("\n换表中止，源码未改动：" + (e && e.message ? e.message : e));
  process.exit(1);
}
