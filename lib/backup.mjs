/**
 * 备份一致性（exe 与 SciLexer.dll 共用）。
 *
 * 「备份」= 与当前文件同一构建的原始文件。AutoShop 的版本资源里 FileVersion 恒为 4.12.0.0，
 * 认不出小版本，所以构建指纹用 PE 头的 TimeDateStamp（链接器写入）；exe 再加文件大小。
 * 本工具的补丁只改节内字节，不碰 PE 头，打没打补丁不影响指纹。
 *
 * AutoShop 升级后安装包会换掉 exe 和 DLL，旧备份随之「过期」：拿它还原等于把新版换回旧版。
 * 所以备份与当前文件不是同一构建时，只把它改名归档（<备份名>.<构建日期>），绝不拿来覆盖当前文件。
 */
import fs from "node:fs";
import { peTimestamp } from "./pe.mjs";

/**
 * 构建指纹：`文件大小:TimeDateStamp`，认不出 PE 返回 null。
 * withSize=false 用于 SciLexer.dll —— 注入 flashfix 会改变它的文件长度。
 */
export function buildOf(buf, { withSize = true } = {}) {
  const ts = peTimestamp(buf);
  if (ts == null) return null;
  return withSize ? `${buf.length}:${ts}` : String(ts);
}

/** 同 buildOf，但只读文件头（状态界面每几秒轮询一次，不必读完整个文件）。读不了返回 null。 */
export function buildOfFile(file, { withSize = true } = {}) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const hdr = Buffer.alloc(0x1000);
    const n = fs.readSync(fd, hdr, 0, 0x1000, 0);
    const ts = n >= 0x40 ? peTimestamp(hdr.subarray(0, n)) : null;
    if (ts == null) return null;
    return withSize ? `${fs.fstatSync(fd).size}:${ts}` : String(ts);
  } catch {
    return null;
  } finally {
    if (fd != null) { try { fs.closeSync(fd); } catch {} }
  }
}

export const sameBuild = (a, b) => a != null && a === b;

/** 归档名里的标签：只留字母数字、点和连字符。 */
const safe = (s) => String(s).replace(/[^A-Za-z0-9.-]+/g, "-");

/** 把过期的备份改名归档（不删除），返回归档路径；重名时追加序号。 */
export function archiveStale(file, label) {
  let dst = `${file}.${safe(label)}`;
  for (let i = 2; fs.existsSync(dst); i++) dst = `${file}.${safe(label)}.${i}`;
  fs.renameSync(file, dst);
  return dst;
}

/**
 * 构建日期标签，如 20260709。接受 TimeDateStamp（秒）或 buildOf() 的指纹串 ——
 * 归档过期备份时只需要文件头，不必把几十 MB 读进来。
 */
export function dateLabel(stampOrBuild) {
  const ts = parseInt(String(stampOrBuild).split(":").pop(), 10);
  if (!Number.isInteger(ts) || ts <= 0 || ts > 0xffffffff) return "unknown";
  return new Date(ts * 1000).toISOString().slice(0, 10).replace(/-/g, "");
}
