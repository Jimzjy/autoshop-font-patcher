/**
 * 测试用的沙箱（scripts/selftest.mjs 与 scripts/e2e.mjs 共用）。
 *
 * 把样本目录的 AutoShop.exe / SciLexer.dll 按站点表还原成「原始文件」，放进一个临时目录；
 * 之后所有落盘操作都对着临时目录，样本目录本身一个字节都不动。
 * 样本目录默认是正式安装目录，可用 AUTOSHOP_DIR 指到别处。
 *
 * 注意：lib/* 在加载时读取 AUTOSHOP_DIR，所以必须先调用 makeSandbox()、再（间接）用到 lib，
 * 且进程里只能调用一次 —— 已加载的模块不会因为环境变量变了而改指向别的目录。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** AutoShop 升级后可能留在安装目录里的旧备份与旧记录。 */
export const LEFTOVERS = ["AutoShop.exe.bak", "AutoShop.exe.patch.json", "AutoShop.exe.orig.json", "SciLexer.dll.bak"];

export async function makeSandbox({ sampleDir } = {}) {
  const src = sampleDir || process.env.AUTOSHOP_DIR || "C:\\Inovance Control\\AutoShop";
  const exeSrc = path.join(src, "AutoShop.exe");
  const dllSrc = path.join(src, "SciLexer.dll");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "autoshop-font-test-"));
  process.env.AUTOSHOP_DIR = dir;

  const load = (m) => import(new URL(`../lib/${m}.mjs`, import.meta.url));
  const P = await load("patch");
  const T = await load("theme");
  const PE = await load("pe");
  const S = await load("scilexer");
  const F = await load("flashfix");
  const B = await load("backup");
  const PR = await load("process");
  const FO = await load("fonts");

  const die = (msg) => {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(msg);
  };
  if (!fs.existsSync(exeSrc) || !fs.existsSync(dllSrc)) {
    die(`样本目录里找不到 AutoShop.exe 或 SciLexer.dll：${src}`);
  }
  const rawExe = fs.readFileSync(exeSrc);
  const rawDll = fs.readFileSync(dllSrc);
  const version = P.detectBuild(rawExe);
  if (version !== P.SUPPORTED_VERSION) {
    die(`样本 AutoShop.exe 是${version ? ` AutoShop ${version}` : "认不出版本的文件"}，而站点表只适配 AutoShop ${P.SUPPORTED_VERSION}：${exeSrc}`);
  }
  if (B.buildOf(rawDll, { withSize: false }) !== S.DLL_SUPPORTED_BUILD) {
    die(`样本 SciLexer.dll 不是 AutoShop ${P.SUPPORTED_VERSION} 那一版：${dllSrc}`);
  }

  // 样本带着补丁时按站点表还原出原始文件；有站点的现值认不出就没法当样本
  const prevColors = P.loadJson(exeSrc + ".patch.json").customColors ?? null;
  let exe0 = rawExe;
  let dll0 = rawDll;
  try {
    if (!P.isPristine(rawExe)) exe0 = P.restoreOriginalBytes(rawExe, prevColors);
    if (!S.dllIsPristine(rawDll)) dll0 = S.originalDllBytes(rawDll, prevColors);
  } catch (e) {
    die(`样本带着站点表之外的改动，还原不出原始文件：${e.message}\n  请换一份干净的 AutoShop ${P.SUPPORTED_VERSION} 做样本。`);
  }
  const exeBuild = B.buildOf(exe0);

  // 样本目录里升级前留下的文件：哪些存在、备份是否属于别的构建（已过期）
  const leftovers = LEFTOVERS.filter((n) => fs.existsSync(path.join(src, n)));
  const bakBuild = fs.existsSync(path.join(src, "AutoShop.exe.bak")) ? B.buildOfFile(path.join(src, "AutoShop.exe.bak")) : null;
  const staleLeftovers = bakBuild != null && !B.sameBuild(bakBuild, exeBuild);

  const sandbox = {
    src,
    dir,
    exe0,
    dll0,
    exeBuild,
    leftovers,
    staleLeftovers,
    bakBuild,
    P, T, PE, S, F, B, PR, FO,
    exe: path.join(dir, "AutoShop.exe"),
    dll: path.join(dir, "SciLexer.dll"),
    /** 清空沙箱，放回原始 exe 与 DLL；extra = 再从样本目录复制的文件名（如升级前的旧备份）。 */
    reset(extra = []) {
      for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true, recursive: true });
      fs.writeFileSync(path.join(dir, "AutoShop.exe"), exe0);
      fs.writeFileSync(path.join(dir, "SciLexer.dll"), dll0);
      for (const n of extra) {
        const from = path.join(src, n);
        if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, n));
      }
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  sandbox.reset();
  return sandbox;
}
