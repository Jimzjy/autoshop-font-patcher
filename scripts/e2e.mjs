#!/usr/bin/env node
/**
 * 端到端测试：在临时副本目录上把图形界面整条链路跑一遍。
 *
 * 自己起 UI 服务（AUTOSHOP_DIR 指到临时副本、随机空闲端口），测完关闭并清理。
 * 样本目录（默认正式安装目录）一个字节都不动。
 *
 * 用法：node scripts/e2e.mjs
 * 前置：先跑通 scripts/selftest.mjs（e2e 不重复验证底层逻辑，只验证 HTTP 与页面链路）。
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { makeSandbox } from "./_sandbox.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const results = [];
const test = async (name, fn) => {
  try {
    await fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, error: String(e?.message ?? e).split("\n")[0] });
  }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const eq = (actual, expect, what) =>
  assert(actual === expect, `${what}：应为 ${JSON.stringify(expect)}，实际 ${JSON.stringify(actual)}`);

const api = async (port, method, p, body) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
};

let sb = null;
let child = null;
let port = 0;
try {
  sb = await makeSandbox();
} catch (e) {
  console.error("无法开始 e2e：" + e.message);
  process.exit(2);
}
const { dir, P, cleanup } = sb;

console.log(`e2e：AutoShop ${P.SUPPORTED_VERSION}  副本目录 ${dir}（样本目录不会被改动）`);

// ── 起 UI 服务（独立进程，AUTOSHOP_DIR 指向副本目录，随机端口） ──
port = 18700 + Math.floor(Math.random() * 200);
const uiScript = path.join(ROOT, "bin", "autoshop-font-ui.mjs");
let out = "";
child = spawn(process.execPath, [uiScript], {
  env: { ...process.env, AUTOSHOP_DIR: dir, PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
child.stdout.on("data", (c) => (out += c));
child.stderr.on("data", (c) => (out += c));
const stop = () => { try { child.kill(); } catch {} };

// 等服务就绪（whoami 会现场枚举进程链，起 PowerShell 较慢，给足超时；端口被占时服务会自动顺延，从输出里找实际地址）
let base = null;
for (let i = 0; i < 60 && !base; i++) {
  await new Promise((r) => setTimeout(r, 200));
  const m = out.match(/界面地址：(http:\/\/127\.0\.0\.1:\d+)/);
  if (!m) continue;
  try {
    const r = await fetch(m[1] + "/api/whoami", { signal: AbortSignal.timeout(30000) });
    if (r.ok) { base = m[1]; port = Number(new URL(base).port); }
  } catch {}
}
await test("UI 服务起来了，whoami 报出本进程", async () => {
  assert(base, "30 秒内没等到服务就绪：" + out.slice(0, 400));
  const { status, json } = await api(port, "GET", "/api/whoami");
  eq(status, 200, "whoami 状态码");
  eq(json.pid, child.pid, "pid");
  assert(json.portOwner && json.portOwner.pid === child.pid, "端口持有者应当是服务进程：" + JSON.stringify(json.portOwner));
});

await test("首页：HTML、标题对", async () => {
  const { status, text } = await api(port, "GET", "/");
  eq(status, 200, "状态码");
  assert(text.startsWith("<!DOCTYPE"), "不是 HTML");
  assert(text.includes("AutoShop 定制工具"), "没有标题");
});

await test("状态：副本目录、原始文件、7 处字体站点全部有效", async () => {
  const { json } = await api(port, "GET", "/api/state");
  eq(json.exists, true, "exists");
  eq(json.supported, true, "supported");
  eq(json.pristine, true, "pristine");
  eq(json.allSitesValid, true, "allSitesValid");
  eq(json.sites.length, 7, "字体站点数");
  eq(json.slotCheck.ok, true, "slotCheck");
  eq(json.dir, dir, "目录应当是副本目录");
  eq(json.running.supported, true, "running.supported");
  eq(json.running.processes.length, 0, "副本目录下没有 AutoShop 在跑");
  eq(json.isolated, true, "AUTOSHOP_DIR 指到副本目录时应报 isolated");
});

await test("字体列表：来自系统注册表，够多且不含 exe 内置之外的字体", async () => {
  const { json } = await api(port, "GET", "/api/fonts");
  assert(Array.isArray(json.fonts) && json.fonts.length > 50, "字体太少：" + (json.fonts?.length ?? 0));
  assert(json.fonts.every((f) => typeof f === "string"), "字体表应是字符串数组");
  assert(json.fonts.some((f) => f === "Consolas"), "没有 Consolas");
  assert(!json.fonts.some((f) => f === "Lucida Sans Typewriter"), "不该有 Lucida Sans Typewriter（它不在系统字体里）");
});

await test("主题列表：original + 三个内置主题 + 角色表", async () => {
  const { json } = await api(port, "GET", "/api/themes");
  eq(json.themes.map((t) => t.key).join(","), "original,dark,atomOneDark,githubDark", "主题键");
  assert(json.themes[0].colors === null, "original 不该有色表");
  assert(Array.isArray(json.roles) && json.roles.length >= 19, "角色表");
});

await test("输入校验：超长 / 非 ASCII / 空请求都被拒，文件不动", async () => {
  const before = fs.readFileSync(path.join(dir, "AutoShop.exe"));
  let r = await api(port, "POST", "/api/apply", { font: "A".repeat(60) });
  eq(r.status, 400, "超长的状态码");
  assert(/超过上限/.test(r.json.error ?? ""), "超长的报错");
  r = await api(port, "POST", "/api/apply", { font: "宋体" });
  eq(r.status, 400, "非 ASCII 的状态码");
  assert(/ASCII/.test(r.json.error ?? ""), "非 ASCII 的报错");
  r = await api(port, "POST", "/api/apply", { font: "" });
  eq(r.status, 400, "空请求的状态码");
  assert(/没有 font 或 theme/.test(r.json.error ?? ""), "空请求的报错");
  assert(fs.readFileSync(path.join(dir, "AutoShop.exe")).equals(before), "exe 被改了");
});

await test("应用内置字体 Lucida Sans Unicode → 换自定义字体 → 还原 → 重新应用", async () => {
  let r = await api(port, "POST", "/api/apply", { font: "Lucida Sans Unicode" });
  eq(r.status, 200, "应用内置字体");
  assert(r.json.ok, "ok");
  eq(r.json.builtin, true, "builtin");
  eq(r.json.state.recordedFont, "Lucida Sans Unicode", "记录的字体");
  eq(r.json.state.pristine, false, "pristine");

  r = await api(port, "POST", "/api/apply", { font: "Cascadia Mono" });
  eq(r.status, 200, "换自定义字体");
  eq(r.json.builtin, false, "builtin");
  eq(r.json.state.slotName, "Cascadia Mono", "落点里的字体名");

  r = await api(port, "POST", "/api/revert", { force: false });
  eq(r.status, 200, "还原");
  assert(r.json.ok && r.json.restored && r.json.matchesOriginal, "还原结果：" + JSON.stringify(r.json));
  eq(r.json.state.pristine, true, "还原后 pristine");
  eq(r.json.state.dllPatched, false, "还原后 DLL 标志");

  // 界面的「按上一版的设置重新应用」链路：还原后记录还在，重放最后一次设置
  const prev = r.json.state.recordedFont;
  r = await api(port, "POST", "/api/apply", { font: prev });
  eq(r.status, 200, "重新应用");
  eq(r.json.state.recordedFont, prev, "字体");
});

stop();
await new Promise((r) => setTimeout(r, 300));
cleanup();

let pass = 0, fail = 0;
for (const r of results) {
  if (r.ok) { pass++; if (process.argv.includes("--verbose")) console.log(`  ✓ ${r.name}`); }
  else { fail++; console.log(`  ✗ ${r.name}\n      ${r.error}`); }
}
console.log(`结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
