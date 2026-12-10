/**
 * SciLexer.dll 补丁：暗色主题下的选区底色、白色光标，以及切窗口闪白修复。
 *
 * DLL 里的这几处是 Scintilla ViewStyle 构造函数与光标位图填充的硬编码默认值，
 * exe 侧发消息改不动，必须直接补字节；主题为 original 时还原为原始值。
 *
 * ## 站点（文件偏移；DLL ImageBase 0x10000000，.text 段 VA = 文件偏移 + 0xC00）
 *  - 0x52026        `6A 00` → `6A FF`   光标位图 memset 填充值 0 → 0xFF（黑光标 → 白光标）
 *  - 0x54B2F / 0x54B4F / 0x54BC5        imm32 `C0 C0 C0 00` → `26 4F 78 00`
 *    ViewStyle 构造函数里三处默认选区色（#C0C0C0）→ #264F78
 *  - 0x54025 / 0x5406D / 0x54A54 / 0x54B6B / 0x54BF7   imm32 `FF FF FF 00` → 主题背景色
 *    默认样式的白底。控件新建、切窗口重绘的瞬间用的是这个默认值，
 *    不改它暗色主题下切窗口会闪白。
 *
 * ## 构建
 * 站点表只对 AutoShop V4.12.0.3 那一版 SciLexer.dll 成立，动手前先认构建
 * （lib/backup.mjs；DLL 只看 TimeDateStamp，不看文件大小 —— 挂上闪白修复会改变长度）。
 * 不是这一版就拒绝写入。应用配色时 exe 与 DLL 的改动是一起备好的，
 * DLL 这边不通过，exe 也不会被改动（见 lib/patch.mjs 的 applyPatch）。
 *
 * ## 备份
 * SciLexer.dll.bak 必须是「与当前 DLL 同一构建的原始文件」。AutoShop 升级前留下的备份
 * 只改名归档，绝不拿来回盖。备份缺失或过期时按站点表重建：摘掉闪白修复节后文件
 * 逐字节回到注入前，再把各站点写回原始值就是原始文件（前提是构建认得出）。
 */
import fs from "node:fs";
import path from "node:path";
import { fonts, sha256, SUPPORTED_VERSION } from "./patch.mjs";
import { THEMES, resolveColors, rgb2colorref } from "./theme.mjs";
import {
  embedFlashfix, stripFlashfix, flashfixWanted, deployFlashfix, getFlashfixStatus,
  scilexerHasFlashfix, readFlashfixAsset,
} from "./flashfix.mjs";
import { buildOf, buildOfFile, sameBuild, archiveStale, dateLabel } from "./backup.mjs";

// 惰性求值：patch.mjs 与本模块相互引用，模块顶层求值时 fonts 可能还没初始化
export function dllPath() { return path.join(path.dirname(fonts.EXE), "SciLexer.dll"); }
export function dllBackup() { return dllPath() + ".bak"; }

/**
 * 已知的 SciLexer.dll 构建，指纹只用 TimeDateStamp。版本号按「与同版 AutoShop.exe
 * 一起安装」对应：两版都是 DLL 先于 exe 几分钟链接出来。
 */
export const DLL_KNOWN_BUILDS = [
  { version: "V4.12.0.2", timestamp: 0x6a61c3c8 },
  { version: "V4.12.0.3", timestamp: 0x6ae99800 },
];

/** 站点表适配的那个构建的指纹（TimeDateStamp 的十进制串）。 */
export const DLL_SUPPORTED_BUILD = String(0x6ae99800);

const CARET = { key: "dll-caret", off: 0x52026, from: Buffer.from([0x6a, 0x00]), to: Buffer.from([0x6a, 0xff]), label: "白色光标" };
const SEL_BYTES = { from: Buffer.from([0xc0, 0xc0, 0xc0, 0x00]), to: Buffer.from([0x26, 0x4f, 0x78, 0x00]) };

// Style 默认构造的白底（FF FF FF 00）。目标色跟随主题背景色（original → 还原白色）。
const STYLE_BACK_FROM = Buffer.from([0xff, 0xff, 0xff, 0x00]);
const styleBackSites = [
  { key: "dll-styleback1", off: 0x54a54, label: "默认样式底色(STYLE_DEFAULT)" }, // VA 0x10055654
  { key: "dll-styleback2", off: 0x54025, label: "默认样式底色(Style构造)" },     // VA 0x10054C25
  { key: "dll-styleback3", off: 0x5406d, label: "默认样式底色(Style复制)" },     // VA 0x10054C6D
  { key: "dll-styleback4", off: 0x54b6b, label: "ViewStyle成员+0x2DA8 白底" },   // VA 0x1005576B
  { key: "dll-styleback5", off: 0x54bf7, label: "ViewStyle成员+0x2DE8 白底" },   // VA 0x100557F7
];

export const DLL_SITES = [
  CARET,
  { key: "dll-sel1", off: 0x54b2f, ...SEL_BYTES, label: "选区底色" },
  { key: "dll-sel2", off: 0x54b4f, ...SEL_BYTES, label: "选区底色2" },
  { key: "dll-sel3", off: 0x54bc5, ...SEL_BYTES, label: "选区底色3" },
  ...styleBackSites.map((s) => ({ ...s, from: STYLE_BACK_FROM })),
];

/** DLL 构建指纹（lib/backup.mjs，不含文件长度）；认不出 PE 返回 null。 */
const dllBuild = (buf) => buildOf(buf, { withSize: false });
const dllVersion = (build) => DLL_KNOWN_BUILDS.find((b) => String(b.timestamp) === build)?.version ?? null;

/** 目标字节：固定站点用 s.to；样式底色站点按主题背景色生成。original → 原始字节。 */
function targetBytes(s, themeKey, customColors) {
  if (s.to) return themeKey === "original" ? s.from : s.to;
  if (themeKey === "original") return s.from;
  return backBytes(resolveColors(themeKey, customColors).back);
}

/** COLORREF（内存里是小端 BGR）后面跟一个 0 字节，与 imm32 站点等长。 */
const backBytes = (backHex) => {
  const cr = rgb2colorref(backHex);
  return Buffer.from([cr & 0xff, (cr >> 8) & 0xff, (cr >> 16) & 0xff, 0x00]);
};

/** 站点现值允许的范围：原始字节 ∪ 各内置主题的目标色 ∪ 自定义色表（本次、上次）的背景色。 */
function allowedSet(s, customColors, prevColors = null) {
  const set = [s.from];
  if (s.to) {
    set.push(s.to);
    return set;
  }
  for (const key of Object.keys(THEMES)) {
    if (key !== "original") set.push(targetBytes(s, key));
  }
  for (const colors of [customColors, prevColors]) {
    if (colors && colors.back) set.push(backBytes(colors.back));
  }
  return set;
}

/**
 * 逐站点描述现值。state：原始 / 已应用（认识的补丁值）/ 不符（被别的程序改过，或版本不同）。
 */
export function dllRows(buf, customColors = null, prevColors = null) {
  return DLL_SITES.map((s) => {
    const cur = buf.subarray(s.off, s.off + s.from.length);
    const isOriginal = cur.equals(s.from);
    const isThemed = !isOriginal && allowedSet(s, customColors, prevColors).some((b) => cur.equals(b));
    return {
      key: s.key,
      off: s.off,
      label: s.label,
      current: cur.toString("hex"),
      isOriginal,
      isThemed,
      state: isOriginal ? "原始" : isThemed ? "已应用" : "不符",
    };
  });
}

/** 现值认不出的站点，每项形如 `dll-sel1@0x54b2f 现值=…`；空数组表示全部认识。 */
export function preflightDll(buf, customColors = null, prevColors = null) {
  return dllRows(buf, customColors, prevColors)
    .filter((r) => r.state === "不符")
    .map((r) => `${r.key}@0x${r.off.toString(16)} 现值=${r.current}`);
}

/** 当前内容是否就是原始 DLL：各站点都是原始值，且没有闪白修复节。 */
export function dllIsPristine(buf) {
  return DLL_SITES.every((s) => buf.subarray(s.off, s.off + s.from.length).equals(s.from))
    && !scilexerHasFlashfix(buf);
}

export function readDll() {
  const file = dllPath();
  if (!fs.existsSync(file)) throw new Error("找不到 " + file);
  return fs.readFileSync(file);
}

function dllMismatchError(buf) {
  const build = dllBuild(buf);
  const v = dllVersion(build);
  return new Error(
    `SciLexer.dll 是${v ? ` AutoShop ${v} 那一版` : "认不出版本的文件"}（TimeDateStamp ${build ?? "读不出"}），` +
    `而 DLL 站点表只适配 AutoShop ${SUPPORTED_VERSION}，不能写入。\n` +
    "只换字体不受影响（配色保持不动即可）；换配色要先重新适配，步骤见 README 的「适配新版 AutoShop」。");
}

/**
 * 在内存里备好 DLL 侧的全部改动，不写任何文件。任何一处不通过都抛错。
 * @returns {{theme: string, buf: Buffer, sourceSha256: string, changed: number, needsWrite: boolean,
 *   dllPatched: boolean, flashfix: boolean, flashfixChanged: boolean, back: string|null}}
 *   buf = 改动后的 DLL 内容；sourceSha256 = 作为输入的 DLL 内容哈希（落盘前复核）；
 *   changed = 改了几个配色站点；flashfix = 该主题是否要闪白修复；back = 主题背景色。
 */
export function buildDllTheme(buf, themeKey, customColors = null, prevColors = null) {
  if (dllBuild(buf) !== DLL_SUPPORTED_BUILD) throw dllMismatchError(buf);
  const bad = preflightDll(buf, customColors, prevColors);
  if (bad.length) {
    throw new Error("SciLexer.dll 补丁位置的现值认不出，已中止（" + bad.join("; ") + "）。" +
      "它可能被别的程序改过；有 SciLexer.dll.bak 的话可以手动恢复。");
  }

  const out = Buffer.from(buf);
  let changed = 0;
  for (const s of DLL_SITES) {
    const target = targetBytes(s, themeKey, customColors);
    if (out.subarray(s.off, s.off + target.length).equals(target)) continue;
    target.copy(out, s.off);
    changed++;
  }

  // 闪白修复：暗色主题 → 挂 flashfix.dll 导入；亮色或 original → 摘掉导入
  const wantFix = flashfixWanted(themeKey, customColors);
  let ff;
  try {
    ff = wantFix ? embedFlashfix(out) : stripFlashfix(out);
  } catch (e) {
    throw new Error(`SciLexer.dll 的闪白修复${wantFix ? "注入" : "摘除"}失败，已中止：${e.message}`);
  }
  // 修复 DLL 的资源文件在这里就校验：缺了它就不能把导入挂进 DLL（挂了却加载不到，AutoShop 会起不来）
  const back = wantFix ? resolveColors(themeKey, customColors).back : null;
  if (wantFix) readFlashfixAsset();

  return {
    theme: themeKey,
    buf: ff.buf,
    sourceSha256: sha256(buf),
    changed,
    needsWrite: changed > 0 || ff.changed,
    dllPatched: themeKey !== "original",
    flashfix: wantFix,
    flashfixChanged: ff.changed,
    back,
  };
}

/**
 * 按站点表重建原始 DLL（纯内存）：摘掉闪白修复节，再把各站点写回原始值。
 * 构建认不出、或站点现值认不出时抛错 —— 那种文件的其余字节也可能被动过，重建结果不可信。
 */
export function originalDllBytes(src, prevColors = null) {
  if (dllBuild(src) !== DLL_SUPPORTED_BUILD) throw new Error("SciLexer.dll 不是适配时那个构建，不能按站点表重建原始文件");
  const bad = preflightDll(src, null, prevColors);
  if (bad.length) throw new Error("SciLexer.dll 有站点的现值认不出，不能按站点表重建原始文件");
  const out = stripFlashfix(src).buf;
  for (const s of DLL_SITES) s.from.copy(out, s.off);
  return out;
}

/** 现有备份的构建指纹；没有备份返回 null。 */
function backupBuild() {
  return fs.existsSync(dllBackup()) ? buildOfFile(dllBackup(), { withSize: false }) : null;
}

/**
 * 保证 SciLexer.dll.bak 是当前 DLL 这一构建的原始文件，返回 { archived }。
 * 已有同一构建的备份就沿用；别的构建的（升级前留下的）改名归档后重建。
 * @param {Buffer} cur 磁盘上当前的 DLL 内容（调用方已确认它的构建与各站点现值）
 */
function ensureDllBackup(cur) {
  const build = dllBuild(cur);
  const bak = dllBackup();
  const old = backupBuild();
  if (old != null && sameBuild(old, build)) return { archived: null };
  let archived = null;
  if (old != null) archived = archiveStale(bak, dateLabel(old));
  fs.writeFileSync(bak, originalDllBytes(cur));
  return { archived };
}

/**
 * 把 buildDllTheme 备好的改动落盘，返回 { changed, dllPatched, flashfix, flashfixChanged, backupArchived }。
 * 顺序：复核 DLL 没被别人动过 → 部署 flashfix.dll / ini → 备份 → 写 DLL。
 * 修复文件必须先于 DLL 就位：DLL 一旦带着导入写入而 flashfix.dll 不在，AutoShop 会起不来。
 */
export function deployDllTheme(plan) {
  const file = dllPath();
  const cur = fs.readFileSync(file);
  if (sha256(cur) !== plan.sourceSha256) {
    throw new Error("SciLexer.dll 在应用过程中被别的程序改动，DLL 侧没有写入。请重新应用一次。");
  }
  if (plan.back) deployFlashfix(plan.back);
  let archived = null;
  // 已经是目标状态时不写 DLL；但只要 DLL 带着补丁而备份不可用，就补一份备份，留作手动恢复的后路
  const fresh = sameBuild(backupBuild(), dllBuild(cur));
  if (plan.needsWrite || (plan.dllPatched && !fresh)) archived = ensureDllBackup(cur).archived;
  if (plan.needsWrite) fs.writeFileSync(file, plan.buf);
  return {
    changed: plan.changed,
    dllPatched: plan.dllPatched,
    flashfix: plan.flashfix,
    flashfixChanged: plan.flashfixChanged,
    backupArchived: archived,
  };
}

/**
 * DLL 的还原来源：none = 当前已是原始文件；backup = 同一构建的 SciLexer.dll.bak；
 * table = 按站点表重建。都没有返回 null。
 */
function restoreSource(cur, prevColors) {
  if (dllIsPristine(cur)) return "none";
  const build = dllBuild(cur);
  if (sameBuild(backupBuild(), build)) return "backup";
  if (build === DLL_SUPPORTED_BUILD && preflightDll(cur, null, prevColors).length === 0) return "table";
  return null;
}

const noSourceError = () => new Error(
  "SciLexer.dll 还带着补丁，却没有可用的还原来源：没有同一版本的备份，各站点的现值也认不出。\n" +
  "exe 与 DLL 都没有改动。要回到原始文件，请用安装包修复或重装 AutoShop。");

/** exe 还原前先确认 DLL 也还原得了：{ ok: true } 或 { ok: false, error }。 */
export function dllRestorable(prevColors = null) {
  if (!fs.existsSync(dllPath())) return { ok: true };
  return restoreSource(fs.readFileSync(dllPath()), prevColors) != null
    ? { ok: true }
    : { ok: false, error: noSourceError().message };
}

/**
 * 还原 DLL（不碰 exe），返回 { restored, archived, source }。
 * 没有还原来源时抛错，且什么都不改。restored=false 表示 DLL 本来就是原始文件。
 */
export function revertDll(prevColors = null) {
  if (!fs.existsSync(dllPath())) return { restored: false, archived: null, source: "none" };
  const file = dllPath();
  const cur = fs.readFileSync(file);
  const build = dllBuild(cur);
  const source = restoreSource(cur, prevColors);
  if (source == null) throw noSourceError();
  if (source === "none") {
    // DLL 本来就是原始文件。目录里若留着别的构建的旧备份（AutoShop 升级前留下的），它对本构建永远用不到：
    // 与 exe 侧一致地改名归档（不删除），免得之后一直显示「备份已过期」
    const old = backupBuild();
    if (old != null && !sameBuild(old, build)) return { restored: false, archived: archiveStale(dllBackup(), dateLabel(old)), source };
    return { restored: false, archived: null, source };
  }

  // 来源确定之后才动文件：备份属于别的构建（升级前留下的）→ 改名归档，绝不拿来回盖
  let content;
  let archived = null;
  const bak = dllBackup();
  if (source === "backup") {
    content = fs.readFileSync(bak);
    if (!dllIsPristine(content)) content = originalDllBytes(content); // 备份本身不干净时按站点表归位
  } else if (fs.existsSync(bak)) {
    archived = archiveStale(bak, dateLabel(buildOfFile(bak, { withSize: false })));
    content = originalDllBytes(cur);
  } else {
    content = originalDllBytes(cur);
  }
  fs.writeFileSync(file, content);
  return { restored: true, archived, source };
}

/** 只读探测 DLL 现状（不动配色时用来如实记录 DLL 状态）。 */
export function probeDll(prevColors = null) {
  if (!fs.existsSync(dllPath())) return { exists: false, patched: false, flashfix: false, valid: true };
  const buf = fs.readFileSync(dllPath());
  const rows = dllRows(buf, null, prevColors);
  const flashfix = scilexerHasFlashfix(buf);
  return {
    exists: true,
    patched: !rows.every((r) => r.isOriginal) || flashfix,
    flashfix,
    valid: rows.every((r) => r.state !== "不符"),
  };
}

/** DLL 当前补丁状态（供界面与命令行展示）。prevColors = 记录里的自定义色表。 */
export function getDllStatus(prevColors = null) {
  const file = dllPath();
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, error: "找不到 " + file, supportedVersion: SUPPORTED_VERSION };
  }
  const buf = fs.readFileSync(file);
  const build = dllBuild(buf);
  const rows = dllRows(buf, null, prevColors);
  const bakBuild = backupBuild();
  const pristine = dllIsPristine(buf);
  return {
    exists: true,
    path: file,
    size: buf.length,
    hash: sha256(buf),
    build,
    version: dllVersion(build),
    supported: build === DLL_SUPPORTED_BUILD,
    supportedVersion: SUPPORTED_VERSION,
    // pristine = 按站点表逐处核对，当前就是原始文件；patched = 带着本工具认识的那套补丁
    pristine,
    patched: !pristine && rows.every((r) => r.state !== "不符"),
    allValid: rows.every((r) => r.state !== "不符"),
    sites: rows.map((r) => ({ key: r.key, off: "0x" + r.off.toString(16), label: r.label, state: r.state })),
    flashfix: getFlashfixStatus(buf),
    // backupStale = 备份属于别的构建（AutoShop 升级前留下的），不能用它还原
    backupExists: bakBuild != null,
    backupStale: bakBuild != null && !sameBuild(bakBuild, build),
    backupVersion: bakBuild != null ? dllVersion(bakBuild) : null,
    restorable: dllRestorable(prevColors),
  };
}
