/**
 * AutoShop 字体补丁核心。
 *
 * ## 原理
 * AutoShop 的代码编辑器基于 Scintilla，字体名是编译期常量：初始化代码用
 * `push imm32` 把字符串地址压栈，紧接着 `call 0xBD1720` —— 该包装函数以
 * （样式号, 字体名）为参数，向 Scintilla 发送消息 0x808（这版 SciLexer 用的是
 * 自家编号，别拿标准 Scintilla 的号码去套）。全 exe 共 7 处属于这套字体初始化代码，
 * 站点后面第一条 `call` 全部指向同一个包装函数。
 *
 * 因此只需改写这 7 处 push 的立即数，让其统一指向同一个字体名字符串。
 * 不增删任何字节，文件大小不变。
 *
 * 字体名字符串有两种来源：
 *   - exe 里本来就有（Consolas / Lucida Sans Typewriter / Lucida Sans Unicode）
 *   - 写入 .rdata 中的一处空闲区（需满足"无代码引用"且"在 VirtSize 内"）
 *
 * ## 版本
 * 上面的地址和下面的站点表只对 AutoShop V4.12.0.3 成立。它的版本资源里 FileVersion
 * 恒为 4.12.0.0，认不出小版本，所以改用「文件大小 + PE 头 TimeDateStamp」当构建指纹
 * （lib/backup.mjs）：不是 SUPPORTED_VERSION 那个构建就拒绝写入；换版本必须重新定位
 * 站点，步骤见 README 的「适配新版 AutoShop」。
 *
 * ## 备份
 * 备份 = 与当前文件同一构建的原始文件。AutoShop 升级会换掉 exe 和 SciLexer.dll，
 * 升级前留下的备份随之过期：只改名归档，绝不拿来覆盖当前文件（那等于把新版换回旧版）。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parsePe, offsetToAbs, isLoadable, peTimestamp } from "./pe.mjs";
import { THEMES, preflightTheme, applyThemeTo } from "./theme.mjs";
import {
  readDll, buildDllTheme, deployDllTheme, getDllStatus, dllRestorable, revertDll, probeDll,
} from "./scilexer.mjs";
import { buildOf, buildOfFile, sameBuild, archiveStale, dateLabel } from "./backup.mjs";

/**
 * AutoShop 安装目录。默认装在 C:\Inovance Control\AutoShop；
 * 环境变量 AUTOSHOP_DIR 可以指到别处（对着副本做自检、联调时用）。
 */
const DIR = process.env.AUTOSHOP_DIR || "C:\\Inovance Control\\AutoShop";
const EXE = path.join(DIR, "AutoShop.exe");

/** 本工具适配并测试过的 AutoShop 版本。地址与偏移均以此版本为准。 */
export const SUPPORTED_VERSION = "V4.12.0.3";

/**
 * 已知的 AutoShop.exe 构建：指纹 = 文件大小 + PE 头 TimeDateStamp（lib/backup.mjs）。
 * 版本号取自注册表卸载项的 DisplayVersion（版本资源里恒为 4.12.0.0，认不出小版本）。
 * 站点表只对 SUPPORTED_VERSION 那个构建有效，其余列在这里只为把「不支持」说清楚。
 */
export const KNOWN_BUILDS = [
  { version: "V4.12.0.2", size: 55592960, timestamp: 0x6a61c602 },
  { version: "V4.12.0.3", size: 55595008, timestamp: 0x6ae99a36 },
];

/** exe 中已有的字体名字符串。地址为绝对虚拟地址。 */
export const BUILTIN_FONTS = [
  { name: "Consolas", addr: 0x1fe2210 },
  { name: "Lucida Sans Typewriter", addr: 0x1fe221c },
  { name: "Lucida Sans Unicode", addr: 0x1fe23dc },
];

/**
 * .rdata 中的可写空闲区，用于写入 exe 里没有的字体名。
 * 选取条件：① 无任何代码引用 ② 段内偏移小于 VirtSize（保证会被加载进内存）
 *           ③ 前后相邻数据不被覆盖
 */
export const SLOT = { off: 0x1b2cfd1, capacity: 60 };

/**
 * 7 处字体初始化站点。
 * off  = push 指令的文件偏移（已逐字节核对）
 * va   = 该指令的虚拟地址（仅用于展示；必须等于 offsetToAbs(pe, off)）
 * from = 它原本压入的字体名字符串地址
 * site1–5 是代码/指令表编辑器（Consolas、Lucida Sans Typewriter），
 * site6–7 是另一套界面（Microsoft YaHei，地址 0x1F148AC，不在 BUILTIN_FONTS 里）。
 */
export const SITES = [
  { key: "site1", off: 0x00eef26d, va: 0x12efe6d, from: 0x1fe2210 },
  { key: "site2", off: 0x00eef23b, va: 0x12efe3b, from: 0x1fe221c },
  { key: "site3", off: 0x0105f05b, va: 0x145fc5b, from: 0x1fe221c },
  { key: "site4", off: 0x01123b07, va: 0x1524707, from: 0x1fe221c },
  { key: "site5", off: 0x011500cb, va: 0x1550ccb, from: 0x1fe221c },
  { key: "site6", off: 0x0038e5be, va: 0x078f1be, from: 0x1f148ac },
  { key: "site7", off: 0x0057dff5, va: 0x097ebf5, from: 0x1f148ac },
];

export const fonts = { DIR, EXE, backup: EXE + ".bak", meta: EXE + ".patch.json", orig: EXE + ".orig.json" };

export const sha256 = (b) => crypto.createHash("sha256").update(b).digest("hex");
const le32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
export const readFontTarget = (buf, off) => buf.readUInt32LE(off + 1);
export const isPushImm32 = (buf, off) => buf[off] === 0x68;
const expected = (from) => Buffer.concat([Buffer.from([0x68]), le32(from)]);

/** 读取 .rdata 里的 C 字符串。 */
export function readCString(buf, off, max = 64) {
  let e = off;
  while (e < buf.length && buf[e] !== 0 && e - off < max) e++;
  return buf.subarray(off, e).toString("ascii");
}

/** 读 JSON，容忍 UTF-8 BOM。 */
export function loadJson(p) {
  if (!fs.existsSync(p)) return {};
  try { return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "")); } catch { return {}; }
}

/** 构建指纹 → 版本号；不在 KNOWN_BUILDS 里返回 null。 */
export const versionOfBuild = (fp) => KNOWN_BUILDS.find((b) => `${b.size}:${b.timestamp}` === fp)?.version ?? null;

/** 这份 exe 内容属于哪个已知构建；认不出返回 null。 */
export const detectBuild = (buf) => versionOfBuild(buildOf(buf));

/** 当前文件不是站点表适配的那个构建时，用它解释为什么拒绝写入。 */
function versionMismatchError(buf) {
  const v = detectBuild(buf);
  return new Error(
    `当前文件是${v ? ` AutoShop ${v}` : "认不出版本的文件（或不是 AutoShop.exe）"}` +
    `（${buf.length} 字节，TimeDateStamp 0x${(peTimestamp(buf) ?? 0).toString(16)}），\n` +
    `而站点表只适配 AutoShop ${SUPPORTED_VERSION}，地址对不上，不能写入。\n` +
    `AutoShop 升级后要先换表，步骤见 README 的「适配新版 AutoShop」。`);
}

/**
 * 落点体检：确认 SLOT 的虚拟地址会被加载进内存。
 * 段内偏移超出 VirtSize 时写入无效，因此这里作为写入前的硬性闸门。
 */
export function checkSlot(buf) {
  const pe = parsePe(buf);
  return {
    ok: isLoadable(pe, SLOT.off),
    section: pe.secs.find((s) => SLOT.off >= s.rptr && SLOT.off < s.rptr + s.rsize)?.name ?? null,
    va: offsetToAbs(pe, SLOT.off),
    reason: isLoadable(pe, SLOT.off) ? null : "落点超出该段 VirtSize，加载后不会被映射",
  };
}

/** 逐站点校验当前字节，判断处于「原始」还是「已打补丁」。 */
export function preflight(buf) {
  return SITES.map((s) => {
    const actual = buf.subarray(s.off, s.off + 5);
    const pushOk = isPushImm32(buf, s.off);
    return {
      key: s.key,
      off: s.off,
      isOriginal: actual.equals(expected(s.from)),
      pushOk,
      target: pushOk ? readFontTarget(buf, s.off) : null,
      bytes: actual.toString("hex"),
    };
  });
}

/** 把目标地址描述成人类可读的名字。 */
export function describeTarget(target, slotAbs, slotName) {
  const b = BUILTIN_FONTS.find((f) => f.addr === target);
  if (b) return b.name;
  if (slotAbs != null && target === slotAbs) return slotName || "(落点)";
  return "0x" + target.toString(16);
}

/**
 * 字体站点「认得出」的现值：仍是 push 指令，且目标是 exe 内置的字体名、落点、或该站点自己的原始地址
 * （site6/7 原本指向 Microsoft YaHei，不在 BUILTIN_FONTS 里，也算认得出）。
 */
const knownFontTarget = (buf, row) => row.pushOk && (row.isOriginal
  || BUILTIN_FONTS.some((f) => f.addr === row.target)
  || offsetToAbs(parsePe(buf), SLOT.off) === row.target);

/** 有字体站点不是 push 指令、或指向不认识的地址时返回这些站点，否则返回空数组。 */
function unknownFontSites(buf) {
  return preflight(buf).filter((r) => !knownFontTarget(buf, r));
}

/**
 * 按站点表把 exe 还原成「原始字节」（纯内存，不落盘）：
 * 字体站点写回原地址、配色站点写回原色、落点清零。表里没列的字节原样保留。
 * 有站点的现值认不出（被别的程序改过）就抛错。prevColors = 上次应用过的自定义色表。
 */
export function restoreOriginalBytes(src, prevColors = null) {
  const bad = unknownFontSites(src);
  if (bad.length) {
    throw new Error("以下字体站点的现值认不出，无法还原为原始文件：\n" +
      bad.map((r) => `  ${r.key} @0x${r.off.toString(16)} ${r.pushOk ? `现值 0x${r.target.toString(16)}` : "不是 push 指令"}`).join("\n"));
  }
  const buf = Buffer.from(src);
  for (const s of SITES) expected(s.from).copy(buf, s.off);
  applyThemeTo(buf, "original", null, prevColors);
  buf.fill(0, SLOT.off, SLOT.off + SLOT.capacity);
  return buf;
}

/**
 * 当前内容是否就是原始文件（按站点表逐处核对，不拷贝）：
 * 字体站点、配色站点全是原始值，落点全 0。表不适用或认不出的现值都算「不是」。
 */
export function isPristine(buf, prevColors = null) {
  try {
    return unknownFontSites(buf).length === 0
      && preflight(buf).every((r) => r.isOriginal)
      && preflightTheme(buf, "original", null, prevColors).every((r) => r.pushOk && r.isOriginal)
      && buf.subarray(SLOT.off, SLOT.off + SLOT.capacity).every((b) => b === 0);
  } catch {
    return false;
  }
}

/**
 * 生成打过补丁的文件内容（不落盘）。字体与配色相互独立：只改传入的维度，
 * 另一个维度的字节保持现状不动。
 * @param {Buffer} src 当前 exe 内容
 * @param {string|null} fontName 目标字体名；null = 不改字体（保留现状）
 * @param {string|null} themeKey 主题 key（含 "original" = 恢复原始配色）；null = 不改配色
 * @returns {{buf: Buffer, font: string|null, builtin: boolean, changed: string[], theme: string|null, themeChanged: string[], slotAbs: number|null}}
 */
export function buildPatch(src, fontName = null, themeKey = null, { customColors = null, prevCustomColors = null } = {}) {
  const useFont = fontName != null && String(fontName).trim() !== "";
  if (!useFont && themeKey == null) throw new Error("至少指定 font 或 theme 之一");
  if (themeKey === "custom" && !customColors) throw new Error("自定义主题需要提供 colors");

  const buf = Buffer.from(src);
  let font = null;
  let builtin = false;
  let slotAbs = null;
  const changed = [];

  if (useFont) {
    const name = String(fontName).trim();
    const b = BUILTIN_FONTS.find((f) => f.name.toLowerCase() === name.toLowerCase());
    if (!b) {
      if (!/^[\x20-\x7e]+$/.test(name)) throw new Error("字体名必须是纯 ASCII 可见字符");
      if (name.length > SLOT.capacity - 1) throw new Error(`字体名 ${name.length} 字符，超过上限 ${SLOT.capacity - 1}`);
    }

    const rows = preflight(buf);
    const bad = rows.filter((r) => !r.pushOk);
    if (bad.length) throw new Error("以下站点不是 push 指令，文件版本可能不符：\n" + bad.map((r) => `  ${r.key} @0x${r.off.toString(16)}`).join("\n"));

    let addr;
    // 换成内置字体时同样清空落点：残留上一个自定义字体名会让 isPristine / status 判错
    if (!buf.subarray(SLOT.off, SLOT.off + SLOT.capacity).every((b2) => b2 === 0)) {
      buf.fill(0, SLOT.off, SLOT.off + SLOT.capacity);
    }
    if (b) {
      addr = b.addr;
    } else {
      const slot = checkSlot(buf);
      if (!slot.ok) throw new Error(`字体名落点无效（0x${SLOT.off.toString(16)}）：${slot.reason}`);
      Buffer.from(name + "\0", "ascii").copy(buf, SLOT.off);
      addr = slot.va;
      slotAbs = slot.va;
    }

    for (const s of SITES) {
      if (readFontTarget(buf, s.off) === addr) continue;
      le32(addr).copy(buf, s.off + 1);
      changed.push(s.key);
    }
    font = b ? b.name : name;
    builtin = Boolean(b);
  }

  let themeChanged = [];
  if (themeKey != null) {
    if (themeKey !== "custom" && themeKey !== "original" && !THEMES[themeKey]) {
      throw new Error(`未知主题：${themeKey}（可用：${Object.keys(THEMES).join(", ")}, original, custom）`);
    }
    themeChanged = applyThemeTo(buf, themeKey, customColors, prevCustomColors);
  }
  if (buf.length !== src.length) throw new Error("内部错误：字节数发生变化");

  return { buf, font, builtin, changed, theme: themeKey, themeChanged, slotAbs };
}

/**
 * 读补丁记录（patch.json / orig.json）。记录描述的是「备份 + 打过补丁的 exe」这一对文件，
 * AutoShop 升级后它们描述的已是上一版的文件，不能拿来解读当前文件 —— 这种记录返回 null。
 * 新版工具写的记录带 build 指纹，直接比对；旧版工具写的没有指纹，以备份的构建为准。
 */
function loadRecord(file, build) {
  const rec = loadJson(file);
  if (rec.build != null) return rec.build === build ? rec : null;
  if (fs.existsSync(fonts.backup) && !sameBuild(buildOfFile(fonts.backup), build)) return null;
  return rec;
}

/**
 * 保证「AutoShop.exe.bak」是当前构建的原始文件。返回 { created, exact, archived[] }。
 * - 已有同一构建的备份：沿用（它就是当初第一次打补丁前存下的原始文件）。
 * - 备份属于别的构建（AutoShop 升级前留下的）：连同它的记录文件改名归档，再重建。
 * - 新备份的内容按站点表还原得出，即原始文件；有站点认不出时退而备份当前内容，
 *   orig.json 记 exact:false（还原只能回到「打补丁之前」，而不是原始文件）。
 */
function ensureBackup(src, prevColors) {
  const build = buildOf(src);
  if (fs.existsSync(fonts.backup) && sameBuild(buildOfFile(fonts.backup), build)) {
    return { created: false, exact: (loadRecord(fonts.orig, build) ?? {}).exact !== false, archived: [] };
  }
  const archived = [];
  if (fs.existsSync(fonts.backup)) {
    // 先判定哪些记录过期再改名：旧版工具写的记录没有构建指纹，是以「备份的构建」为准来判定的
    const label = dateLabel(buildOfFile(fonts.backup));
    const stale = [fonts.backup];
    for (const f of [fonts.meta, fonts.orig]) {
      if (fs.existsSync(f) && loadRecord(f, build) === null) stale.push(f);
    }
    for (const f of stale) archived.push(archiveStale(f, label));
  }
  let content = src;
  let exact = true;
  try { content = restoreOriginalBytes(src, prevColors); } catch { exact = false; }
  fs.writeFileSync(fonts.backup, content);
  fs.writeFileSync(fonts.orig, JSON.stringify({
    build,
    version: versionOfBuild(build),
    exact,
    originalSha256: sha256(content),
    originalSize: content.length,
    savedAt: new Date().toISOString(),
    note: exact
      ? "原始 AutoShop.exe 备份（与当前文件同一构建）。保留此文件才能一键还原。"
      : "打补丁前的 AutoShop.exe 备份。打补丁前它已带有本工具之外的改动，所以不是原始文件。",
  }, null, 2), "utf8");
  return { created: true, exact, archived };
}

/**
 * 执行打补丁并落盘，自动创建备份与记录。字体与配色相互独立：
 * 只应用传入的维度，另一个维度保留上次应用的值（元数据同步保留）。
 *
 * 顺序：核对构建 → exe 与 SciLexer.dll 的改动全部在内存里构建、校验 → 备份 → 落盘。
 * 前两步任何一处不通过，磁盘上一个字节都不动。
 * @param {{font?: string|null, theme?: string|null, colors?: object|null}} opts
 *   font  为 null 时不动字体；theme 为 null 时不动配色；theme 传 "original" 恢复原始配色；
 *   theme 传 "custom" 时 colors 必填（{caret, back, fore:{角色:hex}}）。
 */
export function applyPatch({ font = null, theme = null, colors = null } = {}) {
  if (!fs.existsSync(EXE)) throw new Error("找不到 " + EXE);
  const src = fs.readFileSync(EXE);
  const build = buildOf(src);
  if (versionOfBuild(build) !== SUPPORTED_VERSION) throw versionMismatchError(src);

  const prev = loadRecord(fonts.meta, build) ?? {};
  const prevColors = prev.customColors ?? null;
  const useFont = font != null && String(font).trim() !== "";
  const useTheme = theme != null;
  const built = buildPatch(src, font, theme, { customColors: colors, prevCustomColors: prevColors });
  // 自定义色表：本次提供了就更新记录；没提供（只改字体或换内置主题）沿用上次记录
  const finalCustomColors = useTheme && theme === "custom" ? colors : prevColors;
  const dllPlan = useTheme ? buildDllTheme(readDll(), theme, finalCustomColors, prevColors) : null;

  // 落盘顺序：备份 → SciLexer.dll → exe。前一步失败时后一步不执行，
  // 留下的半截状态（只改了 DLL 或只改了 exe）AutoShop 照常能运行，重新应用一次即可补齐。
  const backup = ensureBackup(src, prevColors);
  // 配色维度联动 SciLexer.dll（选区底色/白光标/闪白修复）：暗色及自定义主题打上，亮色还原。
  // 不动配色时 DLL 原样保留，只如实记下它现在的状态。
  // 不动配色时 DLL 原样保留，只如实记下它现在的状态（patched = 是否带着本工具认识的补丁）
  const dll = dllPlan
    ? deployDllTheme(dllPlan)
    : (() => { const p = probeDll(prevColors); return { changed: 0, dllPatched: p.patched, flashfix: p.flashfix, flashfixChanged: false, backupArchived: null }; })();
  fs.writeFileSync(EXE, built.buf);

  const patched = sha256(built.buf);
  const finalFont = useFont ? built.font : (prev.fontName ?? null);
  const finalTheme = useTheme ? theme : (prev.theme ?? null);
  fs.writeFileSync(fonts.meta, JSON.stringify({
    build,
    patchedSha256: patched,
    patchedSize: built.buf.length,
    fontName: finalFont,
    fontIsBuiltin: useFont ? built.builtin : (prev.fontIsBuiltin ?? null),
    appliedSites: useFont ? built.changed : (prev.appliedSites ?? []),
    theme: finalTheme,
    themeAppliedSites: useTheme ? built.themeChanged : (prev.themeAppliedSites ?? []),
    customColors: finalCustomColors,
    dllPatched: dll.dllPatched,
    flashfix: dll.flashfix,
    slotAbs: useFont ? built.slotAbs : (prev.slotAbs ?? null),
    autoShopVersion: SUPPORTED_VERSION,
    appliedAt: new Date().toISOString(),
  }, null, 2), "utf8");

  return {
    font: finalFont,
    fontChanged: useFont,
    changed: built.changed,
    builtin: built.builtin,
    theme: finalTheme,
    themeChanged: useTheme ? built.themeChanged : [],
    dllChanged: dll.changed,
    dllPatched: dll.dllPatched,
    flashfix: dll.flashfix,
    flashfixChanged: dll.flashfixChanged,
    backupCreated: backup.created,
    backupExact: backup.exact,
    archived: [...backup.archived, ...(dll.backupArchived ? [dll.backupArchived] : [])],
    hash: patched,
    size: built.buf.length,
  };
}

/** 过期备份（属于别的构建）的说明。recoverable = 当前文件的各站点现值还认得出（可以先重新应用一次补丁）。 */
function staleBackupError(bakBuild, recoverable) {
  const bakVersion = versionOfBuild(bakBuild);
  return new Error(
    `备份 ${fonts.backup} 属于${bakVersion ? ` AutoShop ${bakVersion} ` : "另一个构建"}的文件，不能拿来还原 —— ` +
    "覆盖上去等于把新版换回旧版。\n" +
    (recoverable
      ? "当前 AutoShop.exe 的各站点现值认得出：先重新应用一次补丁（它会归档旧备份、按当前文件重建备份），之后就能正常还原。\n"
      : "而当前 AutoShop.exe 已带有站点表之外的改动，没有可用的还原来源。要回到原始文件，请用安装包修复或重装 AutoShop。\n") +
    "过期的备份会在下次应用补丁时自动改名归档。");
}

/**
 * 从备份完整还原（exe 与 SciLexer.dll 一起）。
 * - 备份与当前 exe 是同一构建：先核对当前哈希（force 可越过），再覆盖。
 * - 备份已过期（AutoShop 升级前留下的）：绝不覆盖。当前文件本来就是原始文件时，
 *   把过期备份及其记录改名归档，返回 alreadyOriginal；否则抛错。
 * DLL 没有可用的还原来源（仍是打过补丁的状态，却没有同一构建的备份）时，
 * exe 和 DLL 都不动。
 * @returns {{hash: string, restored: boolean, alreadyOriginal: boolean, archived: string[], dllRestored: boolean, matchesOriginal: boolean|null}}
 */
export function revertPatch({ force = false } = {}) {
  if (!fs.existsSync(EXE)) throw new Error("找不到 " + EXE);
  if (!fs.existsSync(fonts.backup)) throw new Error("找不到备份 " + fonts.backup + "，无法还原");
  const cur = fs.readFileSync(EXE);
  const build = buildOf(cur);
  const bakBuild = buildOfFile(fonts.backup);
  const meta = loadRecord(fonts.meta, build) ?? {};
  const prevColors = meta.customColors ?? null;

  if (!sameBuild(build, bakBuild)) {
    if (!isPristine(cur, prevColors)) {
      // 站点现值认得出时还有活路（重新应用一次即可重建备份）；认不出就只能安装包修复了
      let recoverable = false;
      try { restoreOriginalBytes(cur, prevColors); recoverable = true; } catch {}
      throw staleBackupError(bakBuild, recoverable);
    }
    const dll = revertDll(prevColors); // DLL 还带着补丁而没有可用备份时会在这里抛错，下面的归档都不执行
    const label = dateLabel(bakBuild);
    const archived = [fonts.backup, fonts.meta, fonts.orig]
      .filter((f) => f === fonts.backup || (fs.existsSync(f) && loadRecord(f, build) === null))
      .map((f) => archiveStale(f, label));
    if (dll.archived) archived.push(dll.archived);
    return {
      hash: sha256(cur), restored: false, alreadyOriginal: true, archived,
      dllRestored: dll.restored, matchesOriginal: null,
    };
  }

  if (!force && meta.patchedSha256 && sha256(cur) !== meta.patchedSha256) {
    throw new Error(
      "当前文件哈希与记录不符，可能被其他程序改动过，已中止以免覆盖你的改动。\n" +
      `  当前：${sha256(cur)}\n  记录：${meta.patchedSha256}\n` +
      "如确认要强制还原，请勾选「强制还原」。"
    );
  }
  const restorable = dllRestorable(prevColors);
  if (!restorable.ok) throw new Error(restorable.error);
  fs.copyFileSync(fonts.backup, EXE);
  const dll = revertDll(prevColors);

  const restored = sha256(fs.readFileSync(EXE));
  const orig = loadRecord(fonts.orig, build) ?? {};
  return {
    hash: restored,
    restored: true,
    alreadyOriginal: false,
    archived: dll.archived ? [dll.archived] : [],
    dllRestored: dll.restored,
    matchesOriginal: orig.originalSha256 ? restored === orig.originalSha256 : null,
  };
}

/**
 * 上一版（AutoShop 升级前）留下的补丁记录。升级后站点表全部作废，但其中记的字体名、主题、
 * 自定义色表仍可照搬到新版，界面据此提供「按上一版的设置重新应用」。没有过期记录时返回 null。
 */
function previousRecord(build) {
  if (!fs.existsSync(fonts.meta) || loadRecord(fonts.meta, build) !== null) return null;
  const rec = loadJson(fonts.meta) ?? {};
  const bakBuild = fs.existsSync(fonts.backup) ? buildOfFile(fonts.backup) : null;
  return {
    version: rec.autoShopVersion ?? (bakBuild ? versionOfBuild(bakBuild) : null),
    fontName: rec.fontName ?? null,
    theme: rec.theme ?? null,
    customColors: rec.customColors ?? null,
    appliedAt: rec.appliedAt ?? null,
  };
}

/** 汇总当前状态，供界面与命令行共用。 */
export function getStatus() {
  if (!fs.existsSync(EXE)) {
    return { exe: EXE, exists: false, error: "找不到 AutoShop.exe", supportedVersion: SUPPORTED_VERSION, dll: getDllStatus() };
  }
  const buf = fs.readFileSync(EXE);
  const cur = sha256(buf);
  const build = buildOf(buf);
  const version = versionOfBuild(build);
  const meta = loadRecord(fonts.meta, build) ?? {};
  const orig = loadRecord(fonts.orig, build) ?? {};
  const bakBuild = fs.existsSync(fonts.backup) ? buildOfFile(fonts.backup) : null;
  const slotName = readCString(buf, SLOT.off);
  const slot = checkSlot(buf);
  const rows = preflight(buf);

  const pristine = version === SUPPORTED_VERSION ? isPristine(buf, meta.customColors ?? null) : null;
  return {
    exists: true,
    size: buf.length,
    hash: cur,
    dir: DIR,
    // 构建识别：build = 指纹，version = 认得出的版本号，supported = 站点表是否适用
    build,
    version,
    supported: version === SUPPORTED_VERSION,
    supportedVersion: SUPPORTED_VERSION,
    // 备份：backupStale = 备份属于别的构建（AutoShop 升级前留下的），不能用它还原
    backupExists: bakBuild != null,
    backupStale: bakBuild != null && !sameBuild(bakBuild, build),
    backupVersion: bakBuild != null ? versionOfBuild(bakBuild) : null,
    backupExact: orig.exact ?? null,
    originalHash: orig.originalSha256 ?? null,
    isOriginal: orig.originalSha256 ? cur === orig.originalSha256 : null,
    // pristine = 按站点表逐处核对，当前内容就是原始文件（不依赖任何记录）
    pristine,
    patched: meta.patchedSha256 ? cur === meta.patchedSha256 : null,
    // previous = 上一版的补丁记录（只在它已过期、当前构建又受支持时有意义）
    previous: version === SUPPORTED_VERSION ? previousRecord(build) : null,
    recordedFont: meta.fontName ?? null,
    recordedTheme: meta.theme ?? null,
    recordedCustomColors: meta.customColors ?? null,
    themeValid: meta.theme
      ? Boolean(THEMES[meta.theme]) || meta.theme === "original" || (meta.theme === "custom" && Boolean(meta.customColors))
      : null,
    dllPatched: meta.dllPatched ?? null,
    dll: getDllStatus(meta.customColors ?? null),
    appliedAt: meta.appliedAt ?? null,
    slotName,
    slotCapacity: SLOT.capacity,
    slotCheck: slot,
    builtinFonts: BUILTIN_FONTS.map((f) => f.name),
    allSitesValid: rows.every((r) => r.pushOk),
    themeSites: meta.theme && (THEMES[meta.theme] || meta.theme === "original" || (meta.theme === "custom" && meta.customColors))
      ? preflightTheme(buf, meta.theme, meta.customColors ?? null, meta.customColors ?? null).map((r) => ({
          key: r.key,
          off: "0x" + r.off.toString(16),
          role: r.role,
          ok: r.ok,
          // 文件按站点表判定为原始时，即使记录还留着、主题色恰等于原色，也如实标「原始」
          state: pristine ? "原始" : r.isTarget ? "主题色" : r.isOriginal ? "原始" : "不符",
        }))
      : [],
    sites: rows.map((r) => ({
      key: r.key,
      off: "0x" + r.off.toString(16),
      isOriginal: r.isOriginal,
      ok: r.pushOk,
      target: r.pushOk ? describeTarget(r.target, slot.va, slotName) : "非 push 指令",
    })),
  };
}
