#!/usr/bin/env node
/**
 * autoshop-font-patcher —— 命令行版
 *
 * 用法：
 *   node bin/autoshop-font-patcher.mjs status                        查看状态与逐点字节预检
 *   node bin/autoshop-font-patcher.mjs list                          列出内置字体与落点容量
 *   node bin/autoshop-font-patcher.mjs install                       应用默认字体 Consolas
 *   node bin/autoshop-font-patcher.mjs install --font "Cascadia Mono"  换成指定字体（不动配色）
 *   node bin/autoshop-font-patcher.mjs install --theme dark          只应用暗色主题（不动字体）
 *   node bin/autoshop-font-patcher.mjs install --theme original      恢复原始配色
 *   node bin/autoshop-font-patcher.mjs install --previous            AutoShop 升级后，按上一版的设置重新应用
 *   node bin/autoshop-font-patcher.mjs revert                        从备份完整还原
 *   node bin/autoshop-font-patcher.mjs revert --force                同上，但跳过「哈希与记录不符」的拦截
 *
 * 可用主题见 list 的输出；自定义色表只有图形界面能传（命令行除了 --previous 没有入口）。
 * AutoShop 不在默认目录时，用环境变量 AUTOSHOP_DIR 指定安装目录。
 * 需要先关闭 AutoShop。
 */
import { fonts, BUILTIN_FONTS, SLOT, getStatus, applyPatch, revertPatch } from "../lib/patch.mjs";
import { THEMES } from "../lib/theme.mjs";
import { assertNotRunning } from "../lib/process.mjs";
import { isInstalledFont } from "../lib/fonts.mjs";

const THEME_KEYS = Object.keys(THEMES).join("|");
const list = (a) => (a?.length ? a.join(", ") : "无");
const themeLabel = (t) => (t === "custom" ? "自定义主题" : t === "original" ? "原始配色" : t);

/** 把备份文件的情况说清楚：是谁的备份、能不能用来还原。 */
function describeBackup(s) {
  if (!s.backupExists) return "不存在";
  let t = fonts.backup;
  if (s.backupStale) {
    t += `\n            ★ 过期：属于${s.backupVersion ? ` AutoShop ${s.backupVersion} ` : "另一个构建"}的文件，不能拿来还原`
      + "（下次应用补丁时会把它改名归档，再按当前文件重新备份）";
  } else {
    t += s.backupExact === false
      ? "\n            不精确：备份的是「打补丁之前」的文件，不是原始文件"
      : "\n            与原始文件逐字节一致";
  }
  return t;
}

function describeDll(d) {
  if (!d.exists) return `找不到 ${d.path}`;
  const ver = d.version ? `AutoShop ${d.version}` : "认不出的构建";
  if (!d.supported) return `${ver}  ★ 与适配版本不符，配色站点不能写入（换字体不受影响）`;
  const state = d.pristine ? "原始" : d.patched ? "已打补丁" : "已变化（站点现值认不出）";
  const ff = d.flashfix?.embedded ? "已嵌入" : "未嵌入";
  const bak = d.backupStale ? "过期" : d.backupExists ? "有" : "无";
  const warn = [!d.allValid ? "★ 有站点不符" : "", d.patched && !d.restorable?.ok ? "★ 没有可用的还原来源" : ""]
    .filter(Boolean).join("；");
  return `${ver}  ${state}  flashfix ${ff}  备份 ${bak}${warn ? "  " + warn : ""}`;
}

function printStatus() {
  const s = getStatus();
  if (!s.exists) return console.error(s.error + "：" + s.exe);
  console.log(`文件        : ${s.exe}`);
  console.log(`当前版本    : ${s.version ? `AutoShop ${s.version}` : "认不出的构建"}（构建 ${s.build}）`);
  if (s.supported) console.log(`适配版本    : AutoShop ${s.supportedVersion}  ✓ 站点表适用`);
  else console.log(`适配版本    : AutoShop ${s.supportedVersion}  ★ 当前构建不匹配，不能写入（需重新定位站点表）`);
  console.log(`大小        : ${s.size}`);
  console.log(`当前哈希    : ${s.hash}`);

  const fontPatched = s.sites.some((r) => !r.isOriginal);
  const themeApplied = Boolean(s.dll?.patched);
  let state;
  if (!s.supported) state = "未知（版本不匹配）";
  else if (s.pristine && !fontPatched) state = "原始版本（按站点表逐处核对）";
  else if (s.patched === true) state = "已应用（哈希与记录一致）";
  else if (s.patched === false) state = "已应用，但哈希与记录不符（打补丁之后文件又被改动过）";
  else state = "已应用（没有对应的记录）";
  console.log(`补丁状态    : ${state}${themeApplied ? "；配色已应用" : ""}`);
  console.log(`记录字体    : ${s.recordedFont ?? "(无)"}`);
  console.log(`记录主题    : ${s.recordedTheme ? themeLabel(s.recordedTheme) : "(无)"}`);
  if (s.previous && (s.previous.fontName || s.previous.theme)) {
    const p = s.previous;
    console.log(`上一版设置  : 字体 ${p.fontName ?? "（未改）"} · ${p.theme ? themeLabel(p.theme) : "原始配色"}`
      + ` —— 上一版${p.version ? ` AutoShop ${p.version}` : ""}的记录，升级后没有保留；install --previous 可原样搬到新版`);
  }
  console.log(`落点字体    : "${s.slotName}"`);
  const sc = s.slotCheck;
  console.log(`落点体检    : ${sc.ok ? "通过" : "★ 无效"} (段 ${sc.section}, VA 0x${sc.va?.toString(16)}${sc.reason ? ", " + sc.reason : ""})`);
  console.log(`备份        : ${describeBackup(s)}`);
  console.log(`SciLexer.dll: ${describeDll(s.dll)}`);

  console.log(`\n${s.sites.length} 处字体站点逐字节预检：`);
  for (const r of s.sites) {
    console.log(`  ${r.key.padEnd(6)} off=${r.off.slice(2).padStart(8, "0")}  ${r.isOriginal ? "原始" : "已改 "}  ->  ${r.target}`);
  }
  if (s.themeSites.length) {
    const bad = s.themeSites.filter((r) => r.state === "不符");
    const themed = s.themeSites.filter((r) => r.state === "主题色").length;
    const orig = s.themeSites.filter((r) => r.state === "原始").length;
    console.log(`\n配色站点（记录主题 ${themeLabel(s.recordedTheme)}）：${s.themeSites.length} 处，${themed} 处是主题色，${orig} 处是原始值${bad.length ? `，★ ${bad.length} 处不符` : ""}`);
    for (const r of bad) console.log(`  ★ ${r.key}(${r.role}) @${r.off}`);
  } else {
    console.log("\n配色站点    : 没有已记录的主题（原始配色）");
  }
}

function printList() {
  const s = getStatus();
  console.log("exe 中已有的字体名字符串（无需写入新字节）：");
  for (const f of BUILTIN_FONTS) console.log(`  "${f.name}"  @0x${f.addr.toString(16)}`);
  console.log(`\n可写空闲区：文件偏移 0x${SLOT.off.toString(16)}，容量 ${SLOT.capacity} 字节`);
  console.log(`  即字体名最长 ${SLOT.capacity - 1} 个字符`);
  if (s.exists) console.log(`  当前内容："${s.slotName}"`);
  console.log(`\n落点体检：${s.slotCheck.ok ? "通过" : "★ 无效 —— " + s.slotCheck.reason}`);
  console.log(`\n内置主题：${THEME_KEYS}（original = 恢复原始配色；自定义色表只能在图形界面里调）`);
  console.log("\n提示：字体名必须与系统内完全一致。拼错时 Windows 会静默回退，界面看起来毫无变化。");
}

const USAGE = `用法：status | list | install [--previous] [--font "<名称>"] [--theme ${THEME_KEYS}|original] | revert [--force]`;

/**
 * 解析命令行选项。不认识的选项、缺值的选项一律报错退出：
 * 猜用户想做什么再替他做，比直接报错危险得多。
 * @returns {{font: string|null, theme: string|null, force: boolean, previous: boolean}}
 */
function parseArgs() {
  const args = process.argv.slice(3);
  const opts = { font: null, theme: null, force: false, previous: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--force") opts.force = true;
    else if (a === "--previous") opts.previous = true;
    else if (a === "--font" || a === "--theme") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) {
        console.error(`${a} 后面要跟一个值。\n${USAGE}`);
        process.exit(2);
      }
      opts[a.slice(2)] = v;
      i++;
    } else {
      console.error(`不认识的参数：${a}\n${USAGE}`);
      process.exit(2);
    }
  }
  // theme: null = 该维度保持现状；"none" 保留兼容含义：不动配色
  if (opts.theme === "none") opts.theme = null;
  return opts;
}

function printInstallResult(r, theme) {
  if (r.fontChanged) {
    console.log(`字体      ：${r.font}${r.builtin ? "（exe 内置字符串）" : `（写入空闲区 0x${SLOT.off.toString(16)}）`}`);
    console.log(`改动站点  ：${r.changed.length} 处 ${list(r.changed)}`);
  } else {
    console.log(`字体未改动：${r.font ?? "（尚未应用过，保持原始）"}`);
  }
  if (theme) {
    console.log(`配色      ：${themeLabel(theme)}（exe 配色站点改动 ${r.themeChanged.length} 处）`);
    console.log(`SciLexer  ：改动 ${r.dllChanged} 处，flashfix ${r.flashfix ? "已嵌入" : "未嵌入"}${r.dllPatched ? "" : "（未打补丁）"}`);
  }
  console.log(`备份      ：${r.backupCreated ? "新建 " + fonts.backup : "沿用现有备份"}${r.backupExact ? "（与原始文件逐字节一致）" : "（不精确：见 status）"}`);
  if (r.archived?.length) console.log(`归档      ：${list(r.archived)}`);
  console.log(`字节总数  ：${r.size}（与原文件一致，未增删）`);
  console.log(`新哈希    ：${r.hash}`);
  console.log("\n启动 AutoShop 打开一个含代码/指令表的程序查看效果。");
}

/**
 * 按上一版的设置重新应用（AutoShop 升级后用）。升级会把站点表的改动全部冲掉，
 * 但上一版记录里的字体名、主题照搬到新版仍然成立。--font / --theme 可以覆盖其中一项，
 * 例如上一版用的字体已经卸载时另选一个。
 */
function doInstallPrevious(override) {
  const s = getStatus();
  if (!s.exists) throw new Error(s.error + "：" + s.exe);
  if (!s.supported) {
    throw new Error(`当前文件是 AutoShop ${s.version || "认不出的构建"}，与适配版本 AutoShop ${s.supportedVersion} 不符，不能写入（需重新定位站点表）。`);
  }
  const p = s.previous;
  if (!p) {
    throw new Error(s.pristine
      ? "升级前没有留下补丁记录，没有可照搬的设置。用 --font / --theme 指定即可。"
      : "当前版本已经应用过补丁，上一版的记录已被替换。用 --font / --theme 指定即可。");
  }
  const font = override.font ?? p.fontName ?? null;
  let theme = override.theme ?? p.theme ?? null;
  let colors = null;
  if (theme === "custom") {
    if (p.customColors) colors = p.customColors;
    else {
      console.warn("上一版的自定义主题没有保存色表，无法照搬，这次只应用字体。");
      theme = null;
    }
  }
  if (!font && !theme) throw new Error("上一版的记录里没有字体和配色，没有可重新应用的内容。");
  if (font) {
    const installed = isInstalledFont(font);
    if (installed === false) {
      throw new Error(`上一版用的字体「${font}」现在不在已安装的字体里（被卸载或改了名）。请用 --font "<名称>" 另选一个，例如：install --previous --font "Cascadia Mono"`);
    }
    if (installed === null) console.warn("读不到系统的字体列表，无法确认上一版用的字体「" + font + "」还在不在。");
  }
  console.log(`按上一版${p.version ? ` AutoShop ${p.version}` : ""}的设置重新应用：字体 ${font ?? "（未改）"} · ${theme ? themeLabel(theme) : "配色不动"}`);
  assertNotRunning();
  printInstallResult(applyPatch({ font, theme, colors }), theme);
}

function doInstall() {
  const opts = parseArgs();
  if (opts.previous) return doInstallPrevious(opts);
  const { font, theme } = opts;
  if (!font && !theme) {
    console.error(`install 需要至少一个选项：--font "<名称>" 或 --theme ${THEME_KEYS}`);
    const s = getStatus();
    if (s.exists && s.supported && s.previous && (s.previous.fontName || s.previous.theme)) {
      const p = s.previous;
      console.error(`上一版${p.version ? ` AutoShop ${p.version}` : ""}用的是：字体 ${p.fontName ?? "（未改）"} · ${p.theme ? themeLabel(p.theme) : "原始配色"}`
        + "\n要把这套设置原样搬到升级后的新版：install --previous");
    }
    process.exit(2);
  }
  if (theme && !THEMES[theme] && theme !== "original") {
    console.error(`不认识的主题 "${theme}"。可用：${THEME_KEYS}, original`);
    process.exit(2);
  }
  assertNotRunning();
  printInstallResult(applyPatch({ font, theme }), theme);
}

function doRevert() {
  const { force } = parseArgs();
  assertNotRunning();
  const r = revertPatch({ force });
  if (r.restored) {
    console.log(`已从备份完整还原：${fonts.EXE}`);
    console.log(`哈希：${r.hash}${r.matchesOriginal ? "  （与原始文件逐字节一致）" : ""}`);
  } else {
    console.log(`当前文件本来就是原始版本，无需还原：${fonts.EXE}`);
  }
  console.log(`SciLexer.dll：${r.dllRestored ? "已还原" : "未改动（本来就是原始文件）"}`);
  if (r.archived?.length) console.log(`已归档过期文件：${list(r.archived)}`);
}

const cmd = process.argv[2] ?? "status";
try {
  if (cmd === "status") printStatus();
  else if (cmd === "list") printList();
  else if (cmd === "install") doInstall();
  else if (cmd === "revert") doRevert();
  else {
    console.error(`未知命令：${cmd}\n${USAGE}`);
    process.exit(2);
  }
} catch (e) {
  console.error("错误：" + e.message);
  process.exit(1);
}
