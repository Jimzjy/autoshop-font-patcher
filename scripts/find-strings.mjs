#!/usr/bin/env node
/**
 * 在 exe 里找 C 字符串及其引用（换表时用来确定字体名字符串的新地址）。
 *
 * 用法：node scripts/find-strings.mjs <exe> "<字符串>" ["<字符串>" …]
 *
 * 对每个字符串列出：全部完整出现位置（前面一个字节是 \0）、文件偏移、绝对虚拟地址、所在段、
 * 是否会被加载、以及全文件中以 4 字节小端值指向该地址的次数（push/mov/lea 等指令与数据指针）。
 * 只读，不修改任何文件。findCStrings 供 scripts/apply-reloc.mjs 复用。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePe, offsetToAbs, sectionAt, isLoadable } from "../lib/pe.mjs";

/** 全文件中 4 字节小端值 v 出现的次数 */
export function countLe32(buf, v) {
  const needle = Buffer.alloc(4);
  needle.writeUInt32LE(v >>> 0);
  let n = 0;
  for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + 1)) n++;
  return n;
}

/**
 * 找 s 作为完整 C 字符串的全部位置。
 * @returns {{off:number, va:number, section:string, loadable:boolean, refs:number}[]}
 */
export function findCStrings(buf, s) {
  const pe = parsePe(buf);
  const pat = Buffer.from(s + "\0", "latin1");
  const out = [];
  for (let at = buf.indexOf(pat); at >= 0 && out.length < 200; at = buf.indexOf(pat, at + 1)) {
    if (at > 0 && buf[at - 1] !== 0) continue; // 必须是完整字符串，不是别的字符串的尾巴
    const sec = sectionAt(pe, at);
    const va = offsetToAbs(pe, at);
    out.push({ off: at, va, section: sec?.name ?? null, loadable: Boolean(sec && isLoadable(pe, at)), refs: va == null ? 0 : countLe32(buf, va) });
  }
  return out;
}

function main() {
  const [exe, ...needles] = process.argv.slice(2);
  if (!exe || !needles.length) { console.error('用法：node scripts/find-strings.mjs <exe> "<字符串>" …'); process.exit(2); }
  const buf = fs.readFileSync(exe);
  for (const s of needles) {
    const hits = findCStrings(buf, s).filter((x) => x.loadable);
    console.log(`"${s}"（${Buffer.byteLength(s)} 字符）：${hits.length} 处会被加载的完整字符串`);
    for (const x of hits) {
      console.log(`  文件偏移 0x${x.off.toString(16).padEnd(10)} VA 0x${x.va.toString(16).padEnd(10)} 段 ${x.section}  被引用 ${x.refs} 次`);
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(fileURLToPath(import.meta.url)).href) main();
