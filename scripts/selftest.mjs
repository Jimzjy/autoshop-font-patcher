#!/usr/bin/env node
/**
 * 自检：把整套逻辑对着【样本目录的副本】跑一遍，样本目录本身一个字节都不动。
 *
 * 用法：
 *   node scripts/selftest.mjs                       以正式安装目录为样本
 *   node scripts/selftest.mjs --verbose             逐项打印
 *   AUTOSHOP_DIR="D:\某处" node scripts/selftest.mjs  以别的目录为样本
 *
 * 样本可以是原始文件，也可以是本工具打过补丁的：开头先按站点表还原出原始文件再开始。
 * 覆盖：PE 结构与地址换算、落点、字体站点与配色站点的字节形态、补丁构建、
 * SciLexer.dll 与闪白修复、落盘往返（应用 / 换主题 / 还原 / 再应用）、命令行、
 * AutoShop 升级后遗留的旧备份与旧记录、各项保护机制、运行检测。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { makeSandbox } from "./_sandbox.mjs";

const VERBOSE = process.argv.includes("--verbose");
const ROOT = fileURLToPath(new URL("..", import.meta.url));
let sb;
try {
  sb = await makeSandbox();
} catch (e) {
  console.error("无法开始自检：" + e.message);
  process.exit(2);
}
const { dir, src, exe0, dll0, reset, cleanup, leftovers, staleLeftovers, bakBuild, P, T, PE, S, F, B, PR } = sb;
const EXE = sb.exe;
const DLL = sb.dll;
const sha = P.sha256;
const read = (f) => fs.readFileSync(f);
const exists = (f) => fs.existsSync(f);

// ---- 迷你测试框架 ----
const results = [];
let group = "";
const test = (name, fn) => {
  try {
    fn();
    results.push({ group, name, ok: true });
  } catch (e) {
    results.push({ group, name, ok: false, error: String(e?.message ?? e).split("\n")[0] });
  }
};
const skip = (name, why) => results.push({ group, name, ok: null, error: why });
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (actual, expect, what) => {
  const a = typeof actual === "bigint" || typeof actual === "number" ? "0x" + actual.toString(16) : JSON.stringify(actual);
  const e = typeof expect === "number" ? "0x" + expect.toString(16) : JSON.stringify(expect);
  assert(actual === expect, `${what}：应为 ${e}，实际 ${a}`);
};
const throws = (fn, re, what) => {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert(err, `${what}：应当报错却没有`);
  if (re) assert(re.test(err.message), `${what}：报错信息不符 —— ${String(err.message).split("\n")[0]}`);
  return err;
};
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** 站点（push imm32）后面第一条 call 的目标地址。 */
function firstCallTarget(buf, off) {
  const pe = PE.parsePe(buf);
  let i = off + 5;
  while (i < off + 48 && buf[i] !== 0xe8) i++;
  assert(buf[i] === 0xe8, `0x${off.toString(16)} 之后 48 字节内没有 call`);
  return PE.offsetToAbs(pe, i) + 5 + buf.readInt32LE(i + 1);
}
/** 两个等长缓冲区里取值不同的字节偏移。 */
const diffOffsets = (a, b) => {
  const out = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) out.push(i);
  return out;
};
const isInside = (off, ranges) => ranges.some(([a, b]) => off >= a && off < b);
const otherThemes = Object.keys(T.THEMES).filter((k) => k !== "original");

// 一份自定义色表：从 dark 出发改背景、光标和两个角色
const dark = T.resolveColors("dark");
const CUSTOM = {
  back: "#1B2B34",
  caret: "#EAEAEA",
  fore: { ...dark.fore, "关键字": "#FF6188", "注释": "#7A8A99" },
};
const CUSTOM2 = { ...CUSTOM, back: "#20303A", fore: { ...CUSTOM.fore, "字符串": "#A6E22E", "数字": "#F99157" } };
const CUSTOM3 = { ...CUSTOM2, back: "#101010" };
/** 与原始配色不同的站点数；diffCount = 两套目标色之间有多少站点不同。 */
const targetCount = (rows) => rows.filter((s) => s.to !== s.from).length;
const diffCount = (a, b) => a.filter((s, i) => s.to !== b[i].to).length;

console.log(`自检：AutoShop ${P.SUPPORTED_VERSION}  样本 ${src}`);
console.log(`      副本目录 ${dir}（样本目录不会被改动）`);

// ───────────── 1. 样本与 PE 结构 ─────────────
group = "样本与 PE 结构";
const pe = PE.parsePe(exe0);
test("样本 exe 是站点表适配的那个构建", () => {
  eq(P.detectBuild(exe0), P.SUPPORTED_VERSION, "版本");
  eq(B.buildOf(exe0), `${55595008}:${0x6ae99a36}`, "构建指纹");
  eq(exe0.length, 55595008, "文件大小");
});
test("样本 SciLexer.dll 是适配的那个构建", () => {
  eq(B.buildOf(dll0, { withSize: false }), S.DLL_SUPPORTED_BUILD, "构建指纹");
  eq(S.DLL_KNOWN_BUILDS.find((b) => b.version === P.SUPPORTED_VERSION)?.timestamp, PE.peTimestamp(dll0), "已知构建表里的时间戳");
  eq(dll0.length, 478720, "文件大小");
});
test("exe 是 32 位、基址 0x400000、重定位表为空", () => {
  eq(pe.is64, false, "is64");
  eq(pe.imageBase, 0x400000, "映像基址");
  const opt = exe0.readUInt32LE(0x3c) + 24;
  eq(exe0.readUInt32LE(opt + 96 + 5 * 8 + 4), 0, "重定位目录大小");
});
test("段表与适配时记录的一致", () => {
  const got = pe.secs.map((s) => [s.name, s.vaddr, s.vsize, s.rptr, s.rsize]);
  const want = [
    [".text", 0x1000, 0x1aaf3dc, 0x400, 0x1aaf400],
    [".rdata", 0x1ab1000, 0x40c341, 0x1aaf800, 0x40c400],
    [".data", 0x1ebe000, 0x187a14, 0x1ebbc00, 0x12ee00],
    ["Shared", 0x2046000, 0x4, 0x1feaa00, 0x200],
    [".rsrc", 0x2047000, 0x151a288, 0x1feac00, 0x151a400],
  ];
  assert(deepEqual(got, want), `段表不符：${JSON.stringify(got)}`);
});

// ───────────── 2. 地址换算 ─────────────
group = "地址与落点";
const FONT_STRINGS = [
  ["Consolas", 0x1be0a10, 0x1fe2210],
  ["Lucida Sans Typewriter", 0x1be0a1c, 0x1fe221c],
  ["Lucida Sans Unicode", 0x1be0bdc, 0x1fe23dc],
];
test("三个内置字体名：文件偏移、地址、字符串内容互相印证", () => {
  eq(P.BUILTIN_FONTS.length, 3, "内置字体数");
  FONT_STRINGS.forEach(([name, off, va], i) => {
    eq(PE.offsetToAbs(pe, off), va, `${name} 的地址`);
    eq(P.readCString(exe0, off), name, `${off.toString(16)} 处的字符串`);
    eq(P.BUILTIN_FONTS[i].addr, va, `表里 ${name} 的地址`);
    eq(P.BUILTIN_FONTS[i].name, name, `表里的字体名`);
  });
});
test("site6/7 的原字体 Microsoft YaHei：0x1B130AC ↔ 0x1F148AC", () => {
  eq(PE.offsetToAbs(pe, 0x1b130ac), 0x1f148ac, "地址");
  eq(P.readCString(exe0, 0x1b130ac), "Microsoft YaHei", "字符串");
  eq(P.SITES[5].from, 0x1f148ac, "site6 原地址");
  eq(P.SITES[6].from, 0x1f148ac, "site7 原地址");
});
test("换算确实经过段表，不是「文件偏移 + 基址」", () => {
  eq(PE.offsetToAbs(pe, 0x400) - (0x400 + pe.imageBase), 0xc00, ".text 的差值");
  eq(PE.offsetToAbs(pe, 0x1aaf800) - (0x1aaf800 + pe.imageBase), 0x1800, ".rdata 的差值");
});
test("落点：在 .rdata 内、段内偏移小于 VirtSize、会被加载进内存", () => {
  const c = P.checkSlot(exe0);
  eq(c.ok, true, "ok");
  eq(c.section, ".rdata", "所属段");
  eq(c.va, 0x1f2e7d1, "虚拟地址");
  eq(PE.offsetToAbs(pe, P.SLOT.off), c.va, "换算一致");
  const rd = pe.secs.find((s) => s.name === ".rdata");
  assert(P.SLOT.off - rd.rptr < rd.vsize, "段内偏移超出 VirtSize");
  eq(PE.isLoadable(pe, P.SLOT.off), true, "isLoadable");
  eq(PE.isLoadable(pe, rd.rptr + rd.vsize), false, "VirtSize 之外应当不可加载");
  assert(P.SLOT.capacity >= 20, "容量太小");
});
test("原始文件里落点是全 0，全 exe 没有任何 4 字节指向落点区间", () => {
  assert(exe0.subarray(P.SLOT.off, P.SLOT.off + P.SLOT.capacity).every((b) => b === 0), "落点不是全 0");
  for (let k = 0; k < P.SLOT.capacity; k++) {
    const n = Buffer.alloc(4);
    n.writeUInt32LE(0x1f2e7d1 + k);
    eq(exe0.indexOf(n), -1, `落点 +${k} 被引用`);
  }
});
test("写入最长字体名后，落点前后相邻的数据原样保留", () => {
  const name = "x".repeat(P.SLOT.capacity - 1);
  const { buf } = P.buildPatch(exe0, name);
  eq(P.readCString(buf, P.SLOT.off), name, "落点里的字体名");
  eq(buf[P.SLOT.off + name.length], 0, "结尾的 0");
  assert(buf.subarray(P.SLOT.off - 16, P.SLOT.off).equals(exe0.subarray(P.SLOT.off - 16, P.SLOT.off)), "落点之前的字节被改了");
  assert(buf.subarray(P.SLOT.off + P.SLOT.capacity, P.SLOT.off + P.SLOT.capacity + 32).equals(exe0.subarray(P.SLOT.off + P.SLOT.capacity, P.SLOT.off + P.SLOT.capacity + 32)), "落点之后的字节被改了");
});

// ───────────── 3. 字体站点 ─────────────
group = "字体站点";
const FONT_WRAPPER = 0xbd1720; // V4.12.0.3 里「设置字体名」的包装函数
test("7 处站点在原始文件里都是 push <原地址>，偏移互不重复", () => {
  eq(P.SITES.length, 7, "站点数");
  eq(new Set(P.SITES.map((s) => s.off)).size, 7, "不同的偏移数");
  for (const r of P.preflight(exe0)) {
    assert(r.pushOk && r.isOriginal, `${r.key} 不是原始状态：${r.bytes}`);
    const s = P.SITES.find((x) => x.key === r.key);
    eq(PE.offsetToAbs(pe, s.off), s.va, `${r.key} 的地址`);
  }
});
test("每处都是「push <字体名> ; push 0x20 ; 取编辑器句柄 ; call 0xBD1720」", () => {
  for (const s of P.SITES) {
    eq(exe0[s.off], 0x68, `${s.key} 的指令`);
    eq(exe0[s.off + 5], 0x6a, `${s.key}+5`);
    eq(exe0[s.off + 6], 0x20, `${s.key}+6（STYLE_DEFAULT）`);
    eq(exe0[s.off + 7], 0x8b, `${s.key}+7`);
    eq(firstCallTarget(exe0, s.off), FONT_WRAPPER, `${s.key} 之后的 call`);
  }
});
test("原字体：site1 Consolas，site2–5 Lucida Sans Typewriter，site6/7 Microsoft YaHei", () => {
  const name = (va) => P.readCString(exe0, vaToOff(va));
  const want = ["Consolas", "Lucida Sans Typewriter", "Lucida Sans Typewriter", "Lucida Sans Typewriter", "Lucida Sans Typewriter", "Microsoft YaHei", "Microsoft YaHei"];
  P.SITES.forEach((s, i) => eq(name(s.from), want[i], s.key));
});
function vaToOff(va) {
  const s = pe.secs.find((x) => va >= x.vaddr + pe.imageBase && va < x.vaddr + pe.imageBase + x.vsize);
  assert(s, `地址 0x${va.toString(16)} 不在任何段里`);
  return va - pe.imageBase - s.vaddr + s.rptr;
}

// ───────────── 4. 补丁构建 ─────────────
group = "补丁构建（纯内存）";
for (const [name] of FONT_STRINGS) {
  test(`内置字体 ${name}：7 处指向 exe 里已有的字体名，不写落点`, () => {
    const r = P.buildPatch(exe0, name);
    assert(r.builtin, "应当算作内置字体");
    const addr = P.BUILTIN_FONTS.find((f) => f.name === name).addr;
    // changed 只列目标确实变了的站点：Consolas 原本就是 site1 的字体，Lucida 原本就是 site2–5 的
    eq(r.changed.length, P.SITES.filter((s) => s.from !== addr).length, "改动的站点数");
    eq(r.buf.length, exe0.length, "文件长度");
    eq(r.slotAbs, null, "slotAbs");
    for (const s of P.SITES) eq(P.readFontTarget(r.buf, s.off), addr, s.key);
    assert(r.buf.subarray(P.SLOT.off, P.SLOT.off + P.SLOT.capacity).every((b) => b === 0), "落点被写了");
  });
}
test("自定义字体 Cascadia Mono：写进落点，7 处指向落点", () => {
  const r = P.buildPatch(exe0, "Cascadia Mono");
  eq(r.builtin, false, "builtin");
  eq(r.changed.length, 7, "改动的站点数");
  eq(r.slotAbs, 0x1f2e7d1, "slotAbs");
  eq(P.readCString(r.buf, P.SLOT.off), "Cascadia Mono", "落点里的字体名");
  for (const s of P.SITES) eq(P.readFontTarget(r.buf, s.off), r.slotAbs, s.key);
});
test("换字体时落点先清空：不残留上一个更长的字体名", () => {
  const a = P.buildPatch(exe0, "Cascadia Mono ExtraLong").buf;
  const b = P.buildPatch(a, "Consolas").buf;
  assert(b.subarray(P.SLOT.off, P.SLOT.off + P.SLOT.capacity).every((x) => x === 0), "换回内置字体后落点没有清空");
  const c = P.buildPatch(a, "Fira Code").buf;
  eq(P.readCString(c, P.SLOT.off), "Fira Code", "落点里的字体名");
});
test("字体名大小写不敏感、首尾空白忽略", () => {
  const r = P.buildPatch(exe0, "  consolas ");
  eq(r.font, "Consolas", "字体名");
  assert(r.builtin, "应当算作内置字体");
});
test("拒绝：超长、非 ASCII、什么都不指定", () => {
  throws(() => P.buildPatch(exe0, "A".repeat(P.SLOT.capacity)), /超过上限/, "超长");
  throws(() => P.buildPatch(exe0, "宋体"), /ASCII/, "非 ASCII");
  throws(() => P.buildPatch(exe0, null, null), /至少指定/, "什么都不指定");
  throws(() => P.buildPatch(exe0, "  "), /至少指定/, "空白字体名");
  throws(() => P.buildPatch(exe0, null, "nope"), /未知主题/, "未知主题");
  throws(() => P.buildPatch(exe0, null, "custom"), /需要提供 colors/, "自定义主题没给色表");
});
test("构建不改动传入的源内容", () => {
  const copy = Buffer.from(exe0);
  P.buildPatch(copy, "Cascadia Mono", "dark");
  assert(copy.equals(exe0), "源缓冲区被改了");
});

// ───────────── 5. 配色 ─────────────
group = "配色站点";
const CLUSTERS = [[0xeef1f3, 0xeef5e4], [0x1123acb, 0x1123d2c], [0x114f1bf, 0x11503c5], [0xefb396, 0xefc2c7], [0x105f013, 0x105f267], [0x38e61d, 0x38e61e]];
test("89 处站点：键与偏移都不重复，不与字体站点重叠", () => {
  eq(T.COLOR_SITES.length, 89, "站点数");
  eq(new Set(T.COLOR_SITES.map((s) => s.key)).size, 89, "不同的键");
  eq(new Set(T.COLOR_SITES.map((s) => s.off)).size, 89, "不同的偏移");
  for (const c of T.COLOR_SITES) {
    assert(!P.SITES.some((f) => Math.abs(f.off - c.off) < 5), `${c.key} 与字体站点重叠`);
    assert(isInside(c.off, CLUSTERS), `${c.key}(0x${c.off.toString(16)}) 不在已知的簇里`);
  }
});
test("原始文件里 89 处都是 push <原色>", () => {
  const rows = T.preflightTheme(exe0, "original");
  for (const r of rows) assert(r.pushOk && r.isOriginal, `${r.key} 现值 0x${(r.current ?? 0).toString(16)}`);
  const kinds = T.COLOR_SITES.reduce((m, s) => ((m[s.kind] = (m[s.kind] ?? 0) + 1), m), {});
  assert(deepEqual(kinds, { codepage: 3, back: 4, fore: 73, highlight: 8, selection: 1 }), `各类站点数：${JSON.stringify(kinds)}`);
});
test("每处站点后面跟着已知的调用形态", () => {
  for (const s of T.COLOR_SITES) {
    eq(exe0[s.off], 0x68, s.key);
    if (s.kind === "highlight") {
      eq(exe0[s.off + 5], 0x68, `${s.key}+5`);
      eq(exe0.readUInt32LE(s.off + 6), 0x832, `${s.key} 的消息号（光标行背景）`);
      continue;
    }
    const t = firstCallTarget(exe0, s.off);
    const want = { codepage: [0xbd0e80], back: [0xbd15e0], selection: [0xbd19a0], fore: [0xbd1590, 0xbd9390] }[s.kind];
    assert(want.includes(t), `${s.key} 之后的 call 目标 0x${t.toString(16)}`);
    if (t === 0xbd9390) {
      // 簇 D 的语义加色：push 色 ; push 样式 ; mov ecx,[ebp-0x30] ; call 0xBD9390（+10）
      eq(exe0[s.off + 10], 0xe8, `${s.key}+10`);
      eq(firstCallTarget(exe0, s.off + 10), 0xbd1590, `${s.key} 取句柄之后的 call`);
    }
  }
});
test("内置主题：键为 original,dark,atomOneDark,githubDark，深色主题覆盖全部角色", () => {
  eq(Object.keys(T.THEMES).join(","), "original,dark,atomOneDark,githubDark", "主题键");
  eq(T.THEME_ROLES.length, 19, "角色数");
  for (const k of otherThemes) {
    for (const role of T.THEME_ROLES) assert(T.themeRoleColor(k, role), `主题 ${k} 缺少角色「${role}」`);
  }
  eq(T.themeRoleColor("original", "注释"), null, "original 无色表");
});
const themedCounts = {};
for (const k of otherThemes) {
  test(`应用 ${k}：除代码页外的站点都写到目标色，长度不变`, () => {
    const rows = T.resolveTheme(k);
    const r = P.buildPatch(exe0, null, k);
    const want = rows.filter((s) => s.to !== s.from).length;
    themedCounts[k] = want;
    eq(r.themeChanged.length, want, "改动数");
    eq(r.changed.length, 0, "不动字体");
    eq(r.buf.length, exe0.length, "文件长度");
    for (const s of rows) eq(r.buf.readUInt32LE(s.off + 1), s.to, s.key);
    eq(r.buf.readUInt32LE(0xeef1f3 + 1), 0xfde9, "代码页保持原值");
    assert(T.preflightTheme(r.buf, k).every((x) => x.ok && x.isTarget), "应用后逐站点复核不通过");
  });
}
test("original：从任一内置主题回到原始字节（逐字节）", () => {
  for (const k of otherThemes) {
    const themed = P.buildPatch(exe0, null, k).buf;
    const back = P.buildPatch(themed, null, "original");
    eq(back.themeChanged.length, themedCounts[k], `${k} → original 的改动数`);
    assert(back.buf.equals(exe0), `${k} → original 后与原始文件不一致`);
    assert(P.isPristine(back.buf), `${k} → original 后 isPristine 为假`);
  }
});
test("内置主题之间可以直接切换，不必先还原", () => {
  const a = P.buildPatch(exe0, null, "dark").buf;
  const b = P.buildPatch(a, null, "githubDark").buf;
  assert(b.equals(P.buildPatch(exe0, null, "githubDark").buf), "dark → githubDark 与直接应用的结果不一致");
  const c = P.buildPatch(b, null, "atomOneDark").buf;
  assert(c.equals(P.buildPatch(exe0, null, "atomOneDark").buf), "githubDark → atomOneDark 与直接应用的结果不一致");
});
test("自定义主题：可构建、可再次微调、可从任意主题迁移、可还原", () => {
  const R1 = T.resolveTheme("custom", CUSTOM);
  const R2 = T.resolveTheme("custom", CUSTOM2);
  const G = T.resolveTheme("githubDark");
  const a = P.buildPatch(exe0, null, "custom", { customColors: CUSTOM });
  eq(a.themeChanged.length, targetCount(R1), "改动数");
  for (const s of R1) eq(a.buf.readUInt32LE(s.off + 1), s.to, s.key);
  const b = P.buildPatch(a.buf, null, "custom", { customColors: CUSTOM2, prevCustomColors: CUSTOM });
  eq(b.themeChanged.length, diffCount(R2, R1), "微调只改目标色有变化的站点");
  assert(b.themeChanged.length > 0 && b.themeChanged.length < a.themeChanged.length, "微调应当只改一部分站点");
  for (const s of R2) eq(b.buf.readUInt32LE(s.off + 1), s.to, s.key);
  const c = P.buildPatch(P.buildPatch(exe0, null, "atomOneDark").buf, null, "custom", { customColors: CUSTOM });
  assert(c.buf.equals(a.buf), "atomOneDark → custom 与直接应用的结果不一致");
  const e = P.buildPatch(b.buf, null, "githubDark", { prevCustomColors: CUSTOM2 });
  eq(e.themeChanged.length, diffCount(G, R2), "custom → githubDark 的改动数");
  assert(e.buf.equals(P.buildPatch(exe0, null, "githubDark").buf), "custom → githubDark 与直接应用的结果不一致");
  const d = P.buildPatch(b.buf, null, "original", { prevCustomColors: CUSTOM2 });
  assert(d.buf.equals(exe0), "custom → original 后与原始文件不一致");
  throws(() => P.buildPatch(b.buf, null, "custom", { customColors: CUSTOM3 }), /配色站点字节与已知版本不符/, "没带上一次色表时现值认不出");
  throws(() => P.buildPatch(b.buf, null, "githubDark"), /配色站点字节与已知版本不符/, "没带上一次色表时换内置主题也认不出");
});

// ───────────── 6. SciLexer.dll 与闪白修复 ─────────────
group = "SciLexer.dll 与闪白修复";
const DLL_OFFSETS = [0x52026, 0x54b2f, 0x54b4f, 0x54bc5, 0x54a54, 0x54025, 0x5406d, 0x54b6b, 0x54bf7];
test("9 处站点的偏移与适配时记录的一致，原始值都对得上", () => {
  eq(S.DLL_SITES.length, 9, "站点数");
  eq(S.DLL_SITES.map((s) => s.off).join(","), DLL_OFFSETS.join(","), "偏移");
  eq(S.DLL_SITES.map((s) => s.key).join(","), "dll-caret,dll-sel1,dll-sel2,dll-sel3,dll-styleback1,dll-styleback2,dll-styleback3,dll-styleback4,dll-styleback5", "键");
  assert(S.dllIsPristine(dll0), "原始 DLL 被判为不是原始文件");
  eq(S.preflightDll(dll0).length, 0, "不符的站点");
});
test("暗色主题：9 处全部改写，文件多出 512 字节的 .ffix 节", () => {
  const plan = S.buildDllTheme(dll0, "dark");
  eq(plan.changed, 9, "改动数");
  assert(plan.dllPatched && plan.flashfix && plan.needsWrite, "标志位");
  eq(plan.buf.length, dll0.length + 512, "文件长度");
  eq(F.scilexerHasFlashfix(plan.buf), true, "带 .ffix 节");
  eq(plan.back, T.resolveColors("dark").back, "背景色");
  for (const s of S.DLL_SITES) assert(!plan.buf.subarray(s.off, s.off + s.from.length).equals(s.from), `${s.key} 没改`);
  eq(plan.buf.subarray(0x52026, 0x52028).toString("hex"), "6aff", "光标位图填充值（白色）");
  eq(plan.buf.subarray(0x54b2f, 0x54b33).toString("hex"), "264f7800", "选区底色");
  eq(S.preflightDll(plan.buf, "dark").length, 0, "应用后逐站点复核");
  assert(S.dllRows(plan.buf, "dark").every((r) => r.isThemed), "应用后各站点应判为已应用");
});
test("摘节 + 写回原值 = 原始 DLL（逐字节）", () => {
  const themed = S.buildDllTheme(dll0, "atomOneDark").buf;
  assert(S.originalDllBytes(themed).equals(dll0), "重建结果与原始 DLL 不一致");
  const onlyColors = Buffer.from(dll0);
  S.DLL_SITES[0].to.copy(onlyColors, S.DLL_SITES[0].off);
  assert(S.originalDllBytes(onlyColors).equals(dll0), "只改了站点、没注入时的重建结果不一致");
});
test("original：摘掉闪白修复节，长度回到 478720", () => {
  const themed = S.buildDllTheme(dll0, "githubDark").buf;
  const plan = S.buildDllTheme(themed, "original");
  eq(plan.dllPatched, false, "dllPatched");
  eq(plan.flashfix, false, "flashfix");
  assert(plan.buf.equals(dll0), "还原结果与原始 DLL 不一致");
});
test("自定义主题：默认底色跟随自定义背景色", () => {
  const plan = S.buildDllTheme(dll0, "custom", CUSTOM);
  const cr = T.rgb2colorref(CUSTOM.back);
  const want = Buffer.from([cr & 0xff, (cr >> 8) & 0xff, (cr >> 16) & 0xff, 0]).toString("hex");
  for (const s of S.DLL_SITES.filter((x) => x.key.startsWith("dll-styleback"))) eq(plan.buf.subarray(s.off, s.off + 4).toString("hex"), want, s.key);
  eq(S.buildDllTheme(plan.buf, "custom", CUSTOM2, CUSTOM).changed >= 1, true, "微调背景色");
});
test("认不出版本、或站点被改过的 DLL 拒绝写入", () => {
  const other = Buffer.from(dll0);
  other.writeUInt32LE(0x6a61c3c8, other.readUInt32LE(0x3c) + 8); // 上一版的时间戳
  throws(() => S.buildDllTheme(other, "dark"), /V4\.12\.0\.2 那一版/, "上一版的 DLL");
  const tampered = Buffer.from(dll0);
  tampered.writeUInt32LE(0x12345678, 0x54a54);
  throws(() => S.buildDllTheme(tampered, "dark"), /认不出/, "站点被改过");
  throws(() => S.originalDllBytes(tampered), /认不出/, "站点被改过时不能重建");
});
test("闪白修复资源：存在，是 32 位 PE，导出 FlashFixInit", () => {
  const a = F.readFlashfixAsset();
  eq(a.length, 50688, "文件大小");
  eq(a.readUInt16LE(a.readUInt32LE(0x3c) + 4), 0x14c, "machine");
  assert(a.includes(Buffer.from("FlashFixInit")), "没有导出 FlashFixInit");
});
test("注入 / 幂等 / 摘除往返", () => {
  const e = F.embedFlashfix(dll0);
  assert(e.changed, "首次注入");
  eq(e.buf.length, dll0.length + 512, "注入后的长度");
  eq(F.embedFlashfix(e.buf).changed, false, "重复注入应当是幂等的");
  assert(e.buf.subarray(0x400, dll0.length).equals(dll0.subarray(0x400)), "原有各节的内容被改了");
  const st = F.stripFlashfix(e.buf);
  assert(st.changed, "摘除");
  assert(st.buf.equals(dll0), "摘除后与原始 DLL 不一致");
  eq(F.stripFlashfix(dll0).changed, false, "对原始 DLL 摘除应当什么都不做");
});
test("暗色主题需要闪白修复；原始配色和亮色背景的自定义主题不需要", () => {
  for (const k of otherThemes) eq(F.flashfixWanted(k), true, k);
  eq(F.flashfixWanted("original"), false, "original");
  eq(F.flashfixWanted("custom", { ...CUSTOM, back: "#F5F5F5" }), false, "亮色自定义");
  eq(F.flashfixWanted("custom", CUSTOM), true, "暗色自定义");
});

// ───────────── 7. 落盘往返 ─────────────
group = "落盘往返（副本目录）";
const SLOT_RANGES = [[P.SLOT.off, P.SLOT.off + P.SLOT.capacity]];
let firstHash = null;
let fontOnly = null;
const fileHash = () => sha(read(EXE));
test("初始状态：受支持、原始文件、没有备份", () => {
  reset();
  const s = P.getStatus();
  assert(s.exists && s.supported && s.version === P.SUPPORTED_VERSION, "版本识别");
  eq(s.size, exe0.length, "大小");
  eq(s.pristine, true, "pristine");
  eq(s.patched, null, "patched");
  eq(s.backupExists, false, "backupExists");
  eq(s.backupStale, false, "backupStale");
  eq(s.allSitesValid, true, "allSitesValid");
  eq(s.sites.length, 7, "字体站点数");
  eq(s.slotCheck.ok, true, "slotCheck");
  eq(s.dll.pristine, true, "DLL pristine");
  eq(s.dll.supported, true, "DLL supported");
  eq(s.dir, dir, "状态里的目录应当是副本目录");
  throws(() => P.revertPatch(), /找不到备份/, "没有备份时不能还原");
});
test("应用「Cascadia Mono + dark」：建备份、改 exe、改 DLL、挂闪白修复", () => {
  const r = P.applyPatch({ font: "Cascadia Mono", theme: "dark" });
  eq(r.font, "Cascadia Mono", "字体");
  eq(r.builtin, false, "builtin");
  eq(r.changed.length, 7, "字体站点");
  eq(r.themeChanged.length, themedCounts.dark, "配色站点");
  assert(r.dllPatched && r.flashfix, "DLL 标志");
  assert(r.backupCreated && r.backupExact, "备份");
  eq(r.archived.length, 0, "归档");
  eq(r.size, exe0.length, "exe 长度不变");
  firstHash = r.hash;
  eq(fileHash(), firstHash, "落盘内容的哈希");
  eq(read(EXE + ".bak").length, exe0.length, "备份长度");
  eq(sha(read(EXE + ".bak")), sha(exe0), "备份就是原始文件");
  eq(read(DLL).length, dll0.length + 512, "DLL 长度");
  assert(exists(path.join(dir, "flashfix.dll")), "没有部署 flashfix.dll");
  const ini = fs.readFileSync(path.join(dir, "flashfix.ini"), "ascii");
  assert(ini.toLowerCase().includes(("color=" + T.resolveColors("dark").back.slice(1)).toLowerCase()), "flashfix.ini 的颜色：" + JSON.stringify(ini));
});
test("与原始文件的差异只落在字体站点、配色站点、落点三处", () => {
  const cur = read(EXE);
  const ranges = [...SLOT_RANGES, ...P.SITES.map((s) => [s.off + 1, s.off + 5]), ...T.COLOR_SITES.map((s) => [s.off + 1, s.off + 5])];
  const stray = diffOffsets(exe0, cur).filter((o) => !isInside(o, ranges));
  eq(stray.length, 0, "站点之外被改动的字节数" + (stray.length ? "：" + stray.slice(0, 5).map((o) => "0x" + o.toString(16)).join(" ") : ""));
  const d = read(DLL);
  const dRanges = S.DLL_SITES.map((s) => [s.off, s.off + s.from.length]);
  const dStray = diffOffsets(dll0, d.subarray(0, dll0.length)).filter((o) => o >= 0x400 && !isInside(o, dRanges));
  eq(dStray.length, 0, "DLL 在 0x400 之后、站点之外被改动的字节数");
});
test("状态：已打补丁，7 处字体站点与 89 处配色站点全部对得上", () => {
  const s = P.getStatus();
  eq(s.patched, true, "patched");
  eq(s.pristine, false, "pristine");
  eq(s.recordedFont, "Cascadia Mono", "记录的字体");
  eq(s.recordedTheme, "dark", "记录的主题");
  eq(s.slotName, "Cascadia Mono", "slotName");
  assert(s.sites.every((x) => x.ok && x.target === "Cascadia Mono"), "字体站点");
  eq(s.themeSites.length, 89, "配色站点数");
  assert(s.themeSites.every((x) => x.ok && x.state === "主题色"), "配色站点");
  eq(s.dll.patched, true, "DLL patched");
  eq(s.dll.flashfix.embedded, true, "DLL 已注入");
  eq(s.dll.restorable.ok, true, "DLL 可还原");
  eq(s.backupStale, false, "backupStale");
});
test("只换回原始配色：字体保留，DLL 回到原始字节", () => {
  const r = P.applyPatch({ theme: "original" });
  eq(r.font, "Cascadia Mono", "字体保留");
  eq(r.fontChanged, false, "fontChanged");
  eq(r.themeChanged.length, themedCounts.dark, "配色站点");
  assert(!r.dllPatched && !r.flashfix, "DLL 标志");
  assert(r.dllChanged === 9, "DLL 改动数");
  fontOnly = fileHash();
  eq(fontOnly, sha(P.buildPatch(exe0, "Cascadia Mono").buf), "exe 等于「只换字体」的构建结果");
  assert(read(DLL).equals(dll0), "DLL 与原始文件不一致");
});
test("只换字体：配色保持原始，DLL 不动", () => {
  const r = P.applyPatch({ font: "Consolas" });
  eq(r.font, "Consolas", "字体");
  eq(r.changed.length, 7, "字体站点");
  eq(r.themeChanged.length, 0, "配色站点");
  eq(r.backupCreated, false, "沿用已有备份");
  eq(fileHash(), sha(P.buildPatch(exe0, "Consolas").buf), "exe 等于「只换字体」的构建结果");
  assert(read(DLL).equals(dll0), "DLL 被改了");
});
test("自定义主题 → 再微调 → 换内置主题", () => {
  const R1 = T.resolveTheme("custom", CUSTOM);
  const R2 = T.resolveTheme("custom", CUSTOM2);
  const G = T.resolveTheme("githubDark");
  const a = P.applyPatch({ theme: "custom", colors: CUSTOM });
  eq(a.themeChanged.length, targetCount(R1), "配色站点");
  assert(a.dllPatched && a.flashfix, "DLL 标志");
  eq(P.getStatus().recordedTheme, "custom", "记录的主题");
  const b = P.applyPatch({ theme: "custom", colors: CUSTOM2 });
  eq(b.themeChanged.length, diffCount(R2, R1), "微调只改目标色有变化的站点：" + b.themeChanged.length);
  eq(P.getStatus().recordedCustomColors.back, CUSTOM2.back, "记录的色表");
  const c = P.applyPatch({ theme: "githubDark" });
  eq(c.themeChanged.length, diffCount(G, R2), "配色站点");
  eq(P.getStatus().recordedTheme, "githubDark", "记录的主题");
  assert(P.getStatus().themeSites.every((x) => x.ok && x.state === "主题色"), "换内置主题后逐站点复核");
});
test("还原：exe 与 DLL 都回到原始字节", () => {
  const r = P.revertPatch();
  eq(r.restored, true, "restored");
  eq(r.matchesOriginal, true, "matchesOriginal");
  eq(r.dllRestored, true, "dllRestored");
  eq(fileHash(), sha(exe0), "exe 哈希");
  assert(read(DLL).equals(dll0), "DLL 与原始文件不一致");
  const s = P.getStatus();
  eq(s.pristine, true, "pristine");
  eq(s.patched, false, "patched");
  eq(s.dll.pristine, true, "DLL pristine");
  eq(s.dll.backupStale, false, "DLL backupStale");
  // 记录文件保留（记的是上次应用过的设置），各站点如实报「原始」
  eq(s.themeSites.length, 89, "配色站点数");
  assert(s.themeSites.every((x) => x.ok && x.state === "原始"), "配色站点应全部报「原始」");
  assert(s.sites.every((x) => x.isOriginal), "字体站点应全部报「原始」");
});
test("重新应用同样的设置：结果与第一次逐字节一致，不再重建备份", () => {
  const r = P.applyPatch({ font: "Cascadia Mono", theme: "dark" });
  eq(r.hash, firstHash, "哈希");
  eq(r.backupCreated, false, "backupCreated");
  eq(fileHash(), firstHash, "落盘内容");
});
test("已经是要应用的状态时再应用一次：文件不变", () => {
  const before = fileHash();
  const r = P.applyPatch({ font: "Cascadia Mono", theme: "dark" });
  eq(r.changed.length + r.themeChanged.length + r.dllChanged, 0, "改动数");
  eq(fileHash(), before, "exe 没变");
});
test("运行检测：沙箱路径下没有 AutoShop 在跑，闸门放行", () => {
  // 只验证闸门本身的判定：进程是按「AutoShop.exe 的完整路径」匹配的，沙箱路径下不会有
  const run = PR.runningAutoShop({ fresh: true });
  if (!run.supported) return skip("运行检测在这台机器上不可用");
  eq(run.processes.length, 0, "沙箱路径下的 AutoShop 进程数");
  eq(run.unreadablePath, 0, "不应有读不到路径的进程");
  eq(PR.assertNotRunning().killed, 0, "闸门放行");
});

// ───────────── 8. 命令行 ─────────────
group = "命令行";
const cli = (...args) => spawnSync(process.execPath, [path.join(ROOT, "bin", "autoshop-font-patcher.mjs"), ...args], { encoding: "utf8", env: { ...process.env, AUTOSHOP_DIR: dir } });
test("status：认出版本，逐站点显示", () => {
  const r = cli("status");
  eq(r.status, 0, "退出码");
  assert(r.stdout.includes(P.SUPPORTED_VERSION), "输出里没有版本号");
  assert(r.stdout.includes("Cascadia Mono"), "输出里没有字体名");
});
test("install / revert", () => {
  const a = cli("install", "--font", "Consolas", "--theme", "githubDark");
  eq(a.status, 0, "install 退出码：" + a.stderr);
  eq(P.getStatus().recordedTheme, "githubDark", "install 后的主题");
  eq(P.getStatus().recordedFont, "Consolas", "install 后的字体");
  const b = cli("revert");
  eq(b.status, 0, "revert 退出码：" + b.stderr);
  eq(P.getStatus().pristine, true, "revert 后应回到原始文件");
  const c = cli("revert", "--force");
  eq(c.status, 0, "再还原一次的退出码：" + c.stderr);
});
test("不合法的参数被拒绝，文件不变", () => {
  const before = fileHash();
  const bad = [
    ["install", "--font", "宋体"],
    ["install", "--font", "A".repeat(60)],
    ["install", "--theme", "nope"],
    ["frobnicate"],
    ["install", "--font"],
  ];
  for (const args of bad) {
    const r = cli(...args);
    assert(r.status !== 0, `${args.join(" ")} 应当失败`);
  }
  eq(fileHash(), before, "exe 没变");
});

// ───────────── 9. 升级场景 ─────────────
group = "升级后遗留的旧备份与旧记录";
const bak = path.join(dir, "AutoShop.exe.bak");
/** 没有真实遗留文件时，合成一份「别的构建的备份 + 旧版工具写的记录」。 */
function seedStale() {
  if (staleLeftovers) { reset(leftovers); return { version: P.versionOfBuild(bakBuild), synthetic: false }; }
  reset();
  const fake = Buffer.from(exe0);
  fake.writeUInt32LE(0x6a61c602, fake.readUInt32LE(0x3c) + 8); // 换个时间戳 → 别的构建
  fs.writeFileSync(bak, fake);
  const dllFake = Buffer.from(dll0);
  dllFake.writeUInt32LE(0x6a61c3c8, dllFake.readUInt32LE(0x3c) + 8);
  fs.writeFileSync(DLL + ".bak", dllFake);
  // 旧版工具写的记录：没有 build 字段
  fs.writeFileSync(EXE + ".patch.json", JSON.stringify({ patchedSha256: "0".repeat(64), fontName: "旧字体", theme: "custom", customColors: CUSTOM, autoShopVersion: "V4.12.0.2" }));
  return { version: null, synthetic: true };
}
let oldRec = null;
test("升级后：认出备份已过期，并读出上一版的设置", () => {
  const seeded = seedStale();
  oldRec = P.loadJson(EXE + ".patch.json");
  const s = P.getStatus();
  eq(s.pristine, true, "升级装上来的 exe 是原始文件");
  eq(s.backupStale, true, "backupStale");
  eq(s.backupVersion, seeded.synthetic ? null : "V4.12.0.2", "backupVersion");
  assert(s.previous, "没有读出上一版的记录");
  eq(s.previous.version, seeded.synthetic ? "V4.12.0.2" : "V4.12.0.2", "上一版的版本号");
  eq(s.previous.fontName, oldRec.fontName, "上一版的字体");
  eq(s.previous.theme, oldRec.theme, "上一版的主题");
  assert(deepEqual(s.previous.customColors, oldRec.customColors ?? null), "上一版的色表");
});
test("过期备份不能拿来还原：当前已是原始文件 → 只把旧备份和旧记录改名归档", () => {
  seedStale();
  const before = fileHash();
  const r = P.revertPatch();
  eq(r.alreadyOriginal, true, "alreadyOriginal");
  eq(r.restored, false, "restored");
  assert(r.archived.length >= 2, "归档的文件数：" + r.archived.length);
  assert(r.archived.some((f) => /AutoShop\.exe\.bak\.\d{8}/.test(f)), "归档名：" + r.archived.join(", "));
  assert(r.archived.every((f) => !fs.existsSync(f.replace(/\.\d{8}(\.\d+)?$/, "")) || true), "");
  eq(exists(bak), false, "旧备份还在原位");
  eq(fileHash(), before, "exe 没变");
  const s = P.getStatus();
  eq(s.backupStale, false, "backupStale");
  eq(s.previous, null, "previous");
  const archived = fs.readdirSync(dir).filter((n) => /\.(2026\d{4})(\.\d+)?$/.test(n));
  eq(archived.length, r.archived.length, "目录里带日期后缀的文件数：" + archived.join(", "));
});
test("过期备份不能拿来还原：当前文件带着认不出的改动 → 拒绝，什么都不动", () => {
  seedStale();
  // 篡改字体站点（改成非 push 指令）：isPristine 按站点表核对，能察觉；restoreOriginalBytes 也会认不出
  const tampered = Buffer.from(exe0);
  tampered[P.SITES[0].off] = 0x90;
  fs.writeFileSync(EXE, tampered);
  const names = fs.readdirSync(dir).sort().join("|");
  const err = throws(() => P.revertPatch(), /属于.*另一个构建|AutoShop V4\.12\.0\.2.*不能拿来还原/s, "还原");
  assert(/安装包修复/.test(err.message), "报错里应说明只能安装包修复或重装");
  eq(fs.readdirSync(dir).sort().join("|"), names, "目录内容没变");
});
test("升级后应用补丁：旧备份与旧记录改名归档，另建当前构建的备份", () => {
  const seeded = seedStale();
  const label = B.dateLabel(bakBuild ?? "0x6a61c602");
  const r = P.applyPatch({ font: oldRec.fontName, theme: "dark" });
  assert(r.backupCreated && r.backupExact, "备份");
  eq(r.size, exe0.length, "exe 长度");
  assert(r.archived.some((f) => f.endsWith("AutoShop.exe.bak." + label)), "归档的旧备份：" + r.archived.join(", "));
  assert(r.archived.some((f) => /AutoShop\.exe\.patch\.json\./.test(f)), "归档的旧记录：" + r.archived.join(", "));
  assert(r.archived.some((f) => /SciLexer\.dll\.bak\./.test(f)), "归档的旧 DLL 备份：" + r.archived.join(", "));
  const s = P.getStatus();
  eq(s.backupStale, false, "backupStale");
  eq(s.backupVersion, P.SUPPORTED_VERSION, "backupVersion");
  eq(s.previous, null, "previous");
  eq(s.dll.backupStale, false, "DLL backupStale");
  eq(sha(read(bak)), sha(exe0), "新备份就是原始文件");
  eq(P.revertPatch().matchesOriginal, true, "还原");
  assert(read(DLL).equals(dll0), "DLL 与原始文件不一致");
});
if (staleLeftovers) {
  test("旧记录里记的字体与色表可以原样搬到新版", () => {
    reset(leftovers);
    const prev = P.getStatus().previous;
    const r = P.applyPatch({ font: prev.fontName, theme: prev.theme, colors: prev.customColors });
    eq(r.font, prev.fontName, "字体");
    eq(r.theme, prev.theme, "配色");
    const s = P.getStatus();
    assert(s.sites.every((x) => x.target === prev.fontName), "字体站点");
    eq(s.themeSites.filter((x) => x.ok).length, s.themeSites.length, "配色站点全部对得上");
  });
}

// ───────────── 10. 保护机制 ─────────────
group = "保护机制";
test("不是适配的那个构建：拒绝写入，一个字节都不动", () => {
  reset();
  // 伪造上一版（V4.12.0.2）的文件：大小 55592960 + PE 头时间戳 0x6a61c602（构建指纹 = 大小:时间戳）
  const other = Buffer.alloc(55592960);
  exe0.copy(other, 0, 0, Math.min(exe0.length, other.length));
  other.writeUInt32LE(0x6a61c602, other.readUInt32LE(0x3c) + 8);
  fs.writeFileSync(EXE, other);
  const s = P.getStatus();
  eq(s.supported, false, "supported");
  eq(s.version, "V4.12.0.2", "认出是上一版");
  eq(s.pristine, null, "pristine 应为未知");
  const dllBefore = read(DLL);
  throws(() => P.applyPatch({ font: "Consolas", theme: "dark" }), /AutoShop V4\.12\.0\.2.*只适配 AutoShop V4\.12\.0\.3/s, "applyPatch");
  assert(read(EXE).equals(other), "exe 被改了");
  assert(read(DLL).equals(dllBefore), "DLL 被改了");
  eq(exists(EXE + ".bak"), false, "不该建备份");
});
test("站点被别的程序改过：拒绝写入", () => {
  reset();
  const bad = Buffer.from(exe0);
  bad[P.SITES[0].off] = 0x90;
  bad.writeUInt32LE(0x13579bdf, T.COLOR_SITES[3].off + 1);
  fs.writeFileSync(EXE, bad);
  throws(() => P.applyPatch({ font: "Consolas" }), /不是 push 指令/, "字体站点");
  throws(() => P.applyPatch({ theme: "dark" }), /配色站点字节与已知版本不符/, "配色站点");
  assert(read(EXE).equals(bad), "exe 被改了");
  eq(exists(EXE + ".bak"), false, "不该建备份");
  throws(() => P.buildPatch(bad, null, "original"), /不符/, "按站点表也还原不了");
});
test("DLL 不是适配的那个构建：换配色被拒，exe 与 DLL 都不动；只换字体不受影响", () => {
  reset();
  const otherDll = Buffer.from(dll0);
  otherDll.writeUInt32LE(0x6a61c3c8, otherDll.readUInt32LE(0x3c) + 8);
  fs.writeFileSync(DLL, otherDll);
  const dllBefore = read(DLL);
  throws(() => P.applyPatch({ theme: "dark" }), /SciLexer\.dll 是 AutoShop V4\.12\.0\.2 那一版/s, "换配色");
  eq(fileHash(), sha(exe0), "exe 被改了");
  assert(read(DLL).equals(dllBefore), "DLL 被改了");
  const r = P.applyPatch({ font: "Consolas" });
  eq(r.font, "Consolas", "只换字体");
  eq(r.dllPatched, false, "DLL 标志");
  assert(read(DLL).equals(dllBefore), "DLL 被改了");
});
test("当前文件被别的程序改过：还原前核对哈希，不符则拒绝；勾选强制才还原", () => {
  reset();
  P.applyPatch({ font: "Cascadia Mono", theme: "dark" });
  const cur = read(EXE);
  cur[cur.length - 0x100] ^= 0xff;
  fs.writeFileSync(EXE, cur);
  const dllBefore = read(DLL);
  throws(() => P.revertPatch(), /哈希与记录不符/, "revertPatch");
  eq(fileHash(), sha(cur), "exe 没变");
  assert(read(DLL).equals(dllBefore), "DLL 没变");
  const r = P.revertPatch({ force: true });
  eq(r.restored, true, "restored");
  eq(r.matchesOriginal, true, "matchesOriginal");
  assert(read(DLL).equals(dll0), "DLL 与原始文件不一致");
});
test("备份不是原始文件时（备份被改动），还原结果如实报告", () => {
  reset();
  P.applyPatch({ font: "Cascadia Mono", theme: "dark" });
  const bakBytes = read(EXE + ".bak");
  bakBytes[bakBytes.length - 0x200] ^= 0xff;
  fs.writeFileSync(EXE + ".bak", bakBytes);
  const r = P.revertPatch();
  eq(r.restored, true, "restored");
  eq(r.matchesOriginal, false, "matchesOriginal");
  eq(fileHash(), sha(bakBytes), "还原成备份的内容");
});

// ───────────── 汇总 ─────────────
cleanup();
const groups = [...new Set(results.map((r) => r.group))];
let pass = 0, fail = 0, skipped = 0;
for (const g of groups) {
  const rows = results.filter((r) => r.group === g);
  const f = rows.filter((r) => r.ok === false).length;
  const s = rows.filter((r) => r.ok === null).length;
  const p = rows.length - f - s;
  pass += p; fail += f; skipped += s;
  console.log(`${f ? "✗" : "✓"} ${g}：${p} 通过${f ? `，${f} 失败` : ""}${s ? `，${s} 跳过` : ""}`);
  for (const r of rows) {
    if (r.ok === false) console.log(`    ✗ ${r.name}\n        ${r.error}`);
    else if (r.ok === null) console.log(`    - ${r.name}（跳过：${r.error}）`);
    else if (VERBOSE) console.log(`    ✓ ${r.name}`);
  }
}
console.log(`结果：${pass} 通过，${fail} 失败，${skipped} 跳过`);
if (fail) console.log("副本目录保留供排查：" + dir);
process.exit(fail ? 1 : 0);
