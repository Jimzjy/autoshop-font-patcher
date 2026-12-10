#!/usr/bin/env node
/**
 * 收尾脚本：确认 AutoShop 已关闭后，把字体和配色设好，再独立校验结果。
 *
 * 用法：node bin/autoshop-finish.mjs                  按上一版的设置收尾；没有上一版记录时用 Consolas
 *       node bin/autoshop-finish.mjs "Cascadia Mono"   只把字体设成指定值（不动配色）
 *       node bin/autoshop-finish.mjs --previous       AutoShop 升级后，按上一版的设置重新应用
 *
 * 用途：给刚用过工具、想确认"到底改成功没有"的人一个可独立核对的入口。
 * 它不依赖界面服务，直接读文件比对。不带参数时，如果留有上一版（升级前）的记录，
 * 就按那一版的字体和配色收尾，并把用了什么打印出来。
 */
import fs from "node:fs";
import crypto from "node:crypto";
import { fonts, SITES, SLOT, getStatus, applyPatch } from "../lib/patch.mjs";
import { parsePe, offsetToAbs } from "../lib/pe.mjs";
import { runningAutoShop } from "../lib/process.mjs";
import { isInstalledFont } from "../lib/fonts.mjs";

const args = process.argv.slice(2);
const wantPrevious = args.includes("--previous");
const fontArg = args.find((a) => !a.startsWith("--")) ?? null;
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const themeLabel = (t) => (t === "custom" ? "自定义主题" : t === "original" ? "原始配色" : t ? "主题 " + t : "原始配色");
const fail = (t) => { console.error(t); process.exit(1); };

const run = runningAutoShop({ fresh: true });
if (!run.supported) {
  console.log("无法确认 AutoShop 是否在运行（" + (run.error || "检测失败") + "），为安全起见中止。");
  console.log("请手动确认软件已关闭后重试。");
  process.exit(1);
}
if (run.processes.length > 0) {
  console.log(`AutoShop 仍在运行（PID ${run.processes.map((p) => p.pid).join(", ")}），无法收尾。`);
  console.log("若是管理员权限启动的，需要手动关闭（提权进程普通权限结束不了）。");
  process.exit(1);
}

const before = getStatus();
if (!before.exists) fail(before.error + "：" + before.exe);
if (!before.supported) {
  fail(`当前文件是 AutoShop ${before.version || "认不出的构建"}，与适配版本 AutoShop ${before.supportedVersion} 不符，不能写入（需重新定位站点表）。`);
}

// 决定这次要应用什么：显式给了字体名就只改字体；否则按上一版的设置（没有上一版记录时用默认字体）
const prev = before.previous;
const usePrevious = !fontArg && prev && (prev.fontName || (prev.theme && prev.theme !== "original"));
if (wantPrevious && !usePrevious) {
  fail(prev
    ? "上一版的记录里没有可用的设置。"
    : "没有可照搬的上一版记录（升级前没用过这个工具，或当前版本已经应用过补丁）。直接写：node bin/autoshop-finish.mjs \"字体名\"");
}
let font = fontArg || "Consolas";
let theme = null;
let colors = null;
if (usePrevious) {
  font = prev.fontName || null;
  theme = prev.theme && prev.theme !== "original" ? prev.theme : null;
  if (theme === "custom") {
    if (prev.customColors && Object.keys(prev.customColors).length) colors = prev.customColors;
    else { console.log("上一版的自定义主题没有保存色表，无法照搬，这次不配色。"); theme = null; }
  }
  const installed = font ? isInstalledFont(font) : true;
  if (installed === false) fail(`上一版用的字体「${font}」现在不在已安装的字体里（被卸载或改了名）。请指定一个：node bin/autoshop-finish.mjs "字体名"`);
  if (installed === null) console.log("读不到系统的字体列表，无法确认上一版用的字体「" + font + "」还在不在。");
  if (!font && !theme) fail("上一版的记录里没有字体和配色，没有可重新应用的内容。");
  console.log(`AutoShop 已关闭，按上一版${prev.version ? ` AutoShop ${prev.version}` : ""}的设置收尾：字体 ${font ?? "（未改）"} · ${theme ? themeLabel(theme) : "配色不动"}`);
} else {
  console.log(`AutoShop 已关闭，开始应用字体「${font}」（不动配色）…`);
}

const r = applyPatch({ font, theme, colors });
if (r.fontChanged || r.changed.length) console.log(`字体         : ${r.font}${r.builtin ? "（exe 内置字符串）" : "（写入空闲区）"}，改动 ${r.changed.length} 处`);
else console.log(`字体         : ${r.font ?? "未改动"}（无需改动）`);
if (theme) console.log(`配色         : ${themeLabel(theme)}，exe 改动 ${r.themeChanged.length} 处，SciLexer.dll 改动 ${r.dllChanged} 处`);
if (r.archived?.length) console.log(`已归档       : ${r.archived.join(", ")}`);
console.log(`备份         : ${r.backupCreated ? "新建 " + fonts.backup : "沿用现有备份"}${r.backupExact ? "（与原始文件逐字节一致）" : "（不精确）"}`);

// 独立校验：重新读文件逐项核对，不依赖上面的返回值
const buf = fs.readFileSync(fonts.EXE);
const pe = parsePe(buf);
const slotAbs = offsetToAbs(pe, SLOT.off);
const targets = [...new Set(SITES.map((s) => "0x" + buf.readUInt32LE(s.off + 1).toString(16)))];
const slotName = (() => { let e = SLOT.off; while (buf[e] !== 0) e++; return buf.subarray(SLOT.off, e).toString("ascii"); })();
const s = getStatus();

console.log("\n=== 校验结果 ===");
console.log(`文件大小     : ${buf.length}`);
console.log(`7 处指向     : ${targets.join(", ")}${targets.length === 1 ? "  （一致 ✓）" : "  ★ 不一致"}`);
console.log(`落点虚拟地址 : 0x${slotAbs?.toString(16)}`);
console.log(`空闲区内容   : "${slotName}"`);
console.log(`落点体检     : ${s.slotCheck.ok ? "通过 ✓" : "★ 无效"}`);
const bad = s.themeSites.filter((x) => x.state === "不符");
const themed = s.themeSites.filter((x) => x.state === "主题色").length;
const themeLine = themeLabel(s.recordedTheme)
  + (s.dll?.patched ? `，${themed} 处主题色已写入` : "，未写入")
  + (bad.length ? `，★ ${bad.length} 处不符` : "  ✓");
console.log(`配色         : ${themeLine}`);
console.log(`哈希与记录   : ${s.patched === true ? "一致 ✓" : s.patched === false ? "★ 不符（打补丁之后文件又被改动过）" : "没有对应的记录"}`);
console.log(`备份存在     : ${s.backupExists ? "是 ✓" : "★ 否"}${s.backupStale ? "  ★ 但属于 AutoShop " + (s.backupVersion || "另一个构建") : ""}`);
if (s.backupExists && !s.backupStale) {
  const orig = fs.readFileSync(fonts.backup);
  let diff = 0;
  for (let i = 0; i < Math.min(buf.length, orig.length); i++) if (buf[i] !== orig[i]) diff++;
  console.log(`与原始差异   : ${diff} 字节`);
  console.log(`原始哈希     : ${sha(orig)}`);
}
console.log(`当前哈希     : ${sha(buf)}`);
console.log("\n现在启动 AutoShop，打开一个含代码/指令表的程序确认字体和配色。");
