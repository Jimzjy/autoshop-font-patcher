/**
 * 界面页面的完整 HTML（含内联样式与脚本）。
 * 单文件、无外部依赖，由 bin/autoshop-font-ui.mjs 直接返回给浏览器。
 * Tab 结构：字体 / 配色 两个页签；配色页含主题预设、逐角色颜色编辑与实时预览。
 */
export const PAGE = String.raw`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AutoShop 定制工具</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.6 "Microsoft YaHei",system-ui,sans-serif; background:#12141a; color:#e6e8ee; }
  .wrap { max-width:980px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:20px; margin:0 0 4px; }
  .sub { color:#8b93a7; font-size:13px; margin-bottom:18px; }
  .tabs { display:flex; gap:6px; border-bottom:1px solid #262b38; margin-bottom:16px; }
  .tab { padding:9px 22px; cursor:pointer; color:#8b93a7; font-size:14px; border:1px solid transparent; border-bottom:none; border-radius:8px 8px 0 0; user-select:none; }
  .tab:hover { color:#e6e8ee; }
  .tab.active { background:#1a1d26; border-color:#262b38; color:#fff; font-weight:600; }
  .pane { display:none; }
  .pane.active { display:block; }
  .card { background:#1a1d26; border:1px solid #262b38; border-radius:10px; padding:18px 20px; margin-bottom:16px; }
  .card h2 { font-size:14px; margin:0 0 14px; color:#aab2c6; font-weight:600; letter-spacing:.4px; }
  .row { display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
  .grow { flex:1; min-width:240px; }
  label { color:#aab2c6; font-size:13px; display:block; margin-bottom:6px; }
  select, input[type=text] { width:100%; padding:9px 11px; background:#0f1116; color:#e6e8ee; border:1px solid #2c3243; border-radius:7px; font-size:14px; font-family:inherit; }
  select:focus, input:focus { outline:none; border-color:#4c7cf3; }
  button { padding:9px 18px; border-radius:7px; border:1px solid #2c3243; background:#232838; color:#e6e8ee; font-size:14px; font-family:inherit; cursor:pointer; }
  button:hover { background:#2b3145; }
  button.primary { background:#3b62d6; border-color:#3b62d6; }
  button.primary:hover { background:#4a71e8; }
  button.danger { border-color:#5a2b2b; background:#2a1a1a; }
  button.danger:hover { background:#3a2222; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .status { display:flex; gap:10px; align-items:center; padding:10px 14px; border-radius:8px; font-size:13px; margin-bottom:14px; flex-wrap:wrap; }
  .ok { background:#12261a; border:1px solid #1f4a2d; color:#8ee0a8; }
  .warn { background:#2a2211; border:1px solid #4d3d18; color:#e8cf8a; }
  .err { background:#2a1515; border:1px solid #4d2020; color:#f0a0a0; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:7px 10px; border-bottom:1px solid #222733; }
  th { color:#8b93a7; font-weight:600; }
  code { background:#0f1116; padding:2px 6px; border-radius:4px; font-size:12px; color:#9fc4ff; }
  /* 操作结果：每张卡片自带一块常驻的礼貌播报区（role=status），结果就近显示在按钮下方，
     不用一闪而过的 toast；没内容的播报区不占高度 */
  .msg { margin-top:12px; padding:11px 14px; border-radius:8px; font-size:13px; white-space:pre-wrap; display:none; }
  .btnmini { margin-left:auto; padding:5px 12px; font-size:12px; }
  .chk { display:inline-flex; align-items:center; gap:6px; margin:0; cursor:pointer; }
  .chk input { margin:0; accent-color:#3b62d6; }
  .chk[hidden] { display:none; }
  .hint { color:#767e91; font-size:12px; margin-top:8px; }
  .kv { color:#8b93a7; font-size:12px; margin-top:10px; word-break:break-all; }
  .foot { color:#5f6678; font-size:12px; margin-top:24px; text-align:center; }
  /* 配色编辑器 */
  .colorgrid { display:grid; grid-template-columns:repeat(auto-fill, minmax(250px, 1fr)); gap:8px 18px; margin-top:10px; }
  .colorrow { display:flex; align-items:center; gap:9px; }
  .colorrow input[type=color] { width:38px; height:28px; padding:1px; border:1px solid #2c3243; border-radius:6px; background:#0f1116; cursor:pointer; flex:none; }
  .colorrow .cname { flex:1; font-size:13px; color:#c6cddd; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .colorrow .chex { font-size:11px; color:#767e91; font-family:Consolas,monospace; }
  .colorrow.dirty .cname::after { content:" *"; color:#e8cf8a; }
  .preview { margin-top:14px; border:1px solid #2c3243; border-radius:8px; padding:12px 14px; font:13px/1.9 Consolas,"JetBrains Mono",monospace; white-space:pre; overflow-x:auto; }
  .curs { display:inline-block; width:2px; height:15px; vertical-align:-2px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>AutoShop 定制工具</h1>
  <div class="sub">修改代码/指令表编辑器的字体与配色，可随时一键还原。</div>

  <div id="runbox"></div>

  <div class="tabs">
    <div class="tab active" data-tab="font">字体</div>
    <div class="tab" data-tab="theme">配色</div>
  </div>

  <div class="pane active" id="pane-font">
    <div class="card">
      <h2>切换字体</h2>
      <label>选择已安装的字体（列表取自系统注册表，避免拼错导致 Windows 静默回退）</label>
      <div class="row">
        <div class="grow"><select id="fontsel"></select></div>
        <button class="primary" id="apply">应用字体</button>
      </div>
      <div class="row" style="margin-top:8px">
        <div class="grow"><input type="text" id="fontcustom" placeholder="例如 Cascadia Mono"></div>
        <button id="applycustom">应用自定义字体</button>
      </div>
      <div class="hint">只改字体，不动配色。</div>
      <div class="msg" id="msg-font" role="status"></div>
    </div>
  </div>

  <div class="pane" id="pane-theme">
    <div class="card">
      <h2>切换配色</h2>
      <div class="row">
        <div class="grow">
          <label>主题预设（代码高亮保留；选「亮色」恢复 AutoShop 原始配色）</label>
          <select id="themesel"></select>
        </div>
        <button class="primary" id="applytheme" style="align-self:flex-end">应用配色</button>
      </div>
      <div class="msg" id="msg-theme" role="status"></div>
      <div class="hint">下方每个部分的颜色都可以单独修改；改动任意颜色后预设自动变为「自定义」。只改配色，不动字体。</div>
      <div class="colorgrid" id="colorgrid"></div>
      <div class="preview" id="preview"></div>
    </div>
  </div>

  <div class="card">
    <h2>当前状态</h2>
    <div id="state">读取中…</div>
    <div class="kv" id="hash"></div>
    <div class="msg" id="msg-state" role="status"></div>
  </div>

  <div class="card">
    <h2>还原</h2>
    <div class="row">
      <button class="danger" id="revert">还原为原始版本</button>
      <label class="chk" id="forcerow" hidden><input type="checkbox" id="forcerevert">强制还原（忽略「哈希与记录不符」）</label>
    </div>
    <div class="hint" id="revwhy"></div>
    <div class="msg" id="msg-revert" role="status"></div>
  </div>

  <div class="foot">只监听 127.0.0.1 · 修改前会确认 AutoShop 已关闭</div>
</div>

<script>
const $ = (id) => document.getElementById(id);

/* ---------- Tab 切换 ---------- */
document.querySelectorAll('.tab').forEach(t => {
  t.onclick = () => {
    document.querySelectorAll('.tab').forEach(x => x.classList.remove('active'));
    document.querySelectorAll('.pane').forEach(x => x.classList.remove('active'));
    t.classList.add('active');
    $('pane-' + t.dataset.tab).classList.add('active');
  };
});

/** 显示一条操作结果。where = 结果显示在哪张卡片里（font / theme / state / revert），就近挨着触发它的按钮。 */
function msg(text, kind, where = 'font') {
  const el = $('msg-' + where) || $('msg-font');
  el.className = 'msg ' + (kind || 'ok');
  el.style.display = 'block';
  el.textContent = text;
}

async function api(path, opts) {
  const r = await fetch(path, opts);
  return await r.json();
}
const post = (path, body) => api(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
});

/* ---------- 配色编辑器状态 ---------- */
let THEMES = [];          // [{key,label,colors}]
let ROLES = [];           // 展示顺序
let curColors = {};       // role -> '#rrggbb'（背景/光标也在内）
let presetDirty = false;  // 用户是否手动改过颜色
let serverCustom = null;  // 服务器记录的 customColors（patch.json）

function getColors(key) {
  const t = THEMES.find(x => x.key === key);
  return t ? t.colors : null;
}
function roleColor(colors, role) {
  if (!colors) return null;
  if (role === '背景') return colors.back;
  if (role === '光标') return colors.caret;
  return colors.fore[role] || null;
}
function buildColorsObject() {
  const fore = {};
  for (const r of ROLES) {
    if (r === '背景' || r === '光标') continue;
    fore[r] = curColors[r];
  }
  return { caret: curColors['光标'], back: curColors['背景'], fore: fore };
}

function renderColorGrid(disabled) {
  $('colorgrid').innerHTML = ROLES.map(r =>
    '<div class="colorrow" data-role="' + r + '">' +
      '<input type="color" id="c_' + r + '" value="' + (curColors[r] || '#000000') + '"' + (disabled ? ' disabled' : '') + '>' +
      '<span class="cname">' + r + '</span>' +
      '<span class="chex" id="x_' + r + '">' + (curColors[r] || '') + '</span>' +
    '</div>').join('');
  ROLES.forEach(r => {
    const inp = $('c_' + r);
    if (!inp) return;
    inp.oninput = () => {
      if (presetDirty === false) {
        // 第一次手动改动：预设下拉切到「自定义」
        presetDirty = true;
        ensureCustomOption();
        $('themesel').value = 'custom';
      }
      curColors[r] = inp.value;
      $('x_' + r).textContent = inp.value;
      inp.closest('.colorrow').classList.add('dirty');
      renderPreview();
    };
  });
}

function ensureCustomOption() {
  const sel = $('themesel');
  if (![...sel.options].some(o => o.value === 'custom')) {
    const o = document.createElement('option');
    o.value = 'custom'; o.textContent = '自定义（当前编辑）';
    sel.appendChild(o);
  }
}

function loadPreset(key) {
  if (key === 'custom') {
    // 自定义：色表可编辑，沿用当前编辑值；为空则用服务器记录或 dark 预设打底
    if (!Object.keys(curColors).length) {
      const src = serverCustom || getColors('dark');
      for (const r of ROLES) curColors[r] = roleColor(src, r) || '#000000';
    }
    presetDirty = true;
    renderColorGrid(false);
    renderPreview();
    return;
  }
  const colors = getColors(key);
  presetDirty = false;
  if (!colors) { // 亮色（恢复原始）：颜色不可编辑
    renderColorGrid(true);
    renderPreview();
    return;
  }
  for (const r of ROLES) curColors[r] = roleColor(colors, r) || curColors[r] || '#000000';
  renderColorGrid(false);
  renderPreview();
}

function renderPreview() {
  const bg = curColors['背景'] || '#1E1E1E';
  const caret = curColors['光标'] || '#AEAFAD';
  const sel = curColors['选区'] || '#264F78';
  const c = r => curColors[r] || '#cccccc';
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const span = (role, txt) => '<span style="color:' + c(role) + '">' + esc(txt) + '</span>';
  const html =
    span('注释', '(* 速度给定，单位 mm/s *)') + '\n' +
    span('变量/标识符', 'fSpeed') + ' ' + span('运算符/亮绿', ':= ') +
    span('数字', '500') + ' ' + span('运算符/亮绿', '+ ') + span('变量/标识符', 'fOffset') +
    span('运算符/亮绿', ' * ') + span('数字', '0.5') + span('特殊符号2', ';') + '\n' +
    span('控制关键字', 'IF') + ' ' + span('变量/标识符', 'bEnable') + ' ' +
    span('控制关键字', 'AND NOT') + ' ' + span('变量/标识符', 'bError') + ' ' +
    span('控制关键字', 'THEN') + '\n' +
    '  ' + span('变量/标识符', 'bResult') + ' ' + span('运算符/亮绿', ':= ') +
    span('函数调用', 'SC_SetReady') + span('特殊符号2', '(') +
    span('常量/TRUE', 'TRUE') + span('特殊符号2', ',') + ' ' +
    span('字符串', "'start'") + span('特殊符号2', ')') + span('特殊符号2', ';') + '\n' +
    span('关键字', 'END_IF') + span('特殊符号2', ';') +
    '<span class="curs" style="background:' + caret + '"></span>';
  const pv = $('preview');
  pv.style.background = bg;
  pv.innerHTML = '<span style="background:' + sel + '">&nbsp;</span>' + html;
}

function renderThemeSelect(selected) {
  const sel = $('themesel');
  sel.innerHTML = THEMES.map(t => '<option value="' + t.key + '">' + t.label + '</option>').join('');
  if (selected) { ensureCustomOption(); sel.value = selected; }
  loadPreset(sel.value);
}
$('themesel').onchange = () => loadPreset($('themesel').value);

/* ---------- 状态渲染 ---------- */
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const themeName = (t) => t === 'custom' ? '自定义主题' : t === 'original' ? '原始配色' : t ? '主题 ' + t : '原始配色';

/* 内容没变就不重绘：轮询每 4 秒跑一次，重复写 innerHTML 会让读屏软件反复播报、按钮白白重建 */
const LAST = new WeakMap();
function setHtml(el, html) {
  if (LAST.get(el) === html) return false;
  LAST.set(el, html);
  el.innerHTML = html;
  return true;
}
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

let LAST_STATE = null;
let FONTLIST = [];

function renderState(s) {
  LAST_STATE = s;
  const bApply = $('apply'), bCustom = $('applycustom'), bTheme = $('applytheme'), bRevert = $('revert');
  if (!s.exists) {
    setHtml($('runbox'), '');
    setHtml($('state'), '<div class="status err">找不到 AutoShop.exe：' + escHtml(s.exe || '') + '</div>');
    setText($('hash'), '');
    bApply.disabled = bCustom.disabled = bTheme.disabled = bRevert.disabled = true;
    return;
  }

  const n = s.running.processes.length;
  const unreadable = s.running.unreadablePath || 0;
  // 三道闸：版本、站点、SciLexer.dll。站点表不适用的文件一律不写
  const versionOk = s.supported !== false;
  const sitesOk = s.allSitesValid !== false;
  const dll = s.dll || {};
  const dllOk = Boolean(dll.exists) && dll.supported !== false && dll.allValid !== false;

  if (!s.running.supported) {
    setHtml($('runbox'), '<div class="status warn">⚠ 无法确认 AutoShop 是否在运行（' + escHtml(s.running.error || '检测失败') + '）。为防止改到运行中的文件，已禁止修改。<button class="btnmini" data-act="refresh">刷新</button></div>');
  } else if (n > 0) {
    const note = unreadable > 0 ? '（其中 ' + unreadable + ' 个路径不可读，通常因为以管理员权限运行）' : '';
    let action;
    if (!versionOk || !sitesOk) action = '<span class="hint" style="margin-left:auto">当前文件不能打补丁，请手动关闭软件</span>';
    else if (unreadable > 0) action = '<span class="hint" style="margin-left:auto">需手动关闭：提权进程普通权限无法结束</span>';
    else action = '<button class="danger btnmini" data-act="kill">强制结束并应用字体</button>';
    setHtml($('runbox'), '<div class="status err">✕ AutoShop 正在运行（PID ' + s.running.processes.map(p => p.pid).join(', ') + '）' + note + ' —— 请先关闭软件，否则拒绝修改。' + action + '</div>');
  } else {
    setHtml($('runbox'), '<div class="status ok">✓ AutoShop 未运行，可以安全修改</div>');
  }
  const blocked = n > 0 || !s.running.supported || !versionOk || !sitesOk;

  const targets = [...new Set(s.sites.map(x => x.target))];
  const rows = [];
  const add = (cls, text) => rows.push('<div class="status ' + cls + '">' + text + '</div>');
  if (!versionOk) {
    add('err', '✕ 版本不匹配：当前文件是 AutoShop ' + escHtml(s.version || '未知构建') + '，站点表只适配 AutoShop ' + escHtml(s.supportedVersion || '') + ' —— 已禁止修改。要先适配新版，步骤见 README 的「适配新版 AutoShop」。');
  } else if (!sitesOk) {
    add('err', '✕ 站点校验异常（有站点不是预期的 push 指令），已禁止修改，请运行 selftest 排查。');
  } else if (s.pristine) {
    add('warn', s.previous ? '原始版本：AutoShop 已升级，当前文件还没打补丁' : '原始版本（未打补丁）');
  } else if (s.patched) {
    add('ok', '✓ 已应用字体：' + escHtml(s.recordedFont || targets[0]) + ' · ' + escHtml(themeName(s.recordedTheme)));
  } else {
    add('warn', '未知状态：哈希与记录不符，或文件带有本工具之外的改动');
  }
  if (s.isolated) add('warn', '⚠ 当前操作的是副本目录（AUTOSHOP_DIR）：' + escHtml(s.dir) + '，不是正式安装目录');
  if (versionOk && s.slotCheck && !s.slotCheck.ok) {
    add('warn', '⚠ 字体名落点无效：' + escHtml(s.slotCheck.reason || '') + ' —— 自定义字体名写入不会生效');
  }
  if (versionOk && s.backupStale) {
    add('warn', '⚠ 现有备份属于 AutoShop ' + escHtml(s.backupVersion || '另一个构建') + '（升级前留下的），不能用来还原当前版本。下次应用补丁时会把它改名归档，并另存当前版本的原始文件。');
  } else if (versionOk && s.backupExists && s.backupExact === false) {
    add('warn', '⚠ 备份不是原始文件：第一次打补丁前 AutoShop.exe 已带有本工具之外的改动，还原只能回到那时的状态。');
  }
  if (dll.exists === false) {
    add('err', '✕ 找不到 SciLexer.dll，无法修改配色（只换字体不受影响）');
  } else if (dll.supported === false) {
    add('warn', '⚠ SciLexer.dll 是另一个构建' + (dll.version ? '（AutoShop ' + escHtml(dll.version) + '）' : '') + '，配色相关修改已禁用；只换字体不受影响。');
  } else if (dll.patched && dll.allValid === false) {
    add('err', '✕ SciLexer.dll 有站点的现值认不出，配色相关修改已禁用');
  } else if (versionOk && dll.backupStale) {
    add('warn', '⚠ SciLexer.dll.bak 是升级前的旧备份，下次应用配色时会自动改名归档');
  }
  const ff = dll.flashfix;
  if (versionOk && s.recordedTheme && s.recordedTheme !== 'original') {
    if (ff && ff.embedded) add('ok', '✓ 切窗闪白修复已启用（flashfix.dll）');
    else add('warn', '⚠ 切窗闪白修复未启用，重新应用一次暗色主题即可');
  }
  if (versionOk && sitesOk && s.pristine && s.previous && (s.previous.fontName || (s.previous.theme && s.previous.theme !== 'original'))) {
    const p = s.previous;
    const gone = p.fontName && p.fontInstalled === false;
    add('warn', '上一版 AutoShop ' + escHtml(p.version || '') + ' 用的是：字体 ' + escHtml(p.fontName || '（未改）') + ' · ' + escHtml(themeName(p.theme))
      + '。升级后这些改动不会保留。'
      + (gone
        ? '字体「' + escHtml(p.fontName) + '」现在不在已安装的字体里，请在「字体」页重新选一个；配色可以在「配色」页单独选。'
        : '<button class="primary btnmini" data-act="reapply">按上一版的设置重新应用</button>'));
  }
  setHtml($('state'), rows.join(''));

  let kv = '文件 ' + s.size + ' 字节  |  哈希 ' + s.hash.slice(0, 16) + '…';
  if (s.slotName) kv += '  |  空闲区内容 "' + s.slotName + '"';
  kv += '  |  适配版本 AutoShop ' + s.supportedVersion;
  if (s.version) kv += '  |  当前版本 ' + s.version;
  setText($('hash'), kv);

  bApply.disabled = blocked;
  bCustom.disabled = blocked;
  bTheme.disabled = blocked || !dllOk;
  bRevert.disabled = blocked || !s.backupExists || s.backupStale;

  // 强制还原：只在「有同一版本的备份、文件不是原始的、哈希又对不上记录」时才有意义。
  // 这块不走 innerHTML 重绘，勾选状态才不会被轮询冲掉。
  const showForce = Boolean(s.supported && s.backupExists && !s.backupStale && s.pristine === false && s.patched === false);
  const forceRow = $('forcerow');
  if (forceRow.hidden !== !showForce) {
    forceRow.hidden = !showForce;
    if (!showForce) $('forcerevert').checked = false;
  }
  let why = '从备份完整恢复 AutoShop.exe 与 SciLexer.dll，空闲区里的字体名一并清除。';
  if (!versionOk) why = '暂不可用：版本不匹配，没有适用于当前文件的备份。';
  else if (s.backupStale) why = '暂不可用：备份属于 AutoShop ' + (s.backupVersion || '另一个构建') + '，不能拿来还原当前版本（覆盖上去等于把新版换回旧版）。应用一次补丁即可换成本版本的备份。';
  else if (!s.backupExists) why = '暂不可用：还没有备份。第一次应用补丁时会自动留一份原始文件的备份。';
  setText($('revwhy'), why);
}

async function refresh() {
  const [s, f, t] = await Promise.all([api('/api/state'), api('/api/fonts'), api('/api/themes')]);
  renderState(s);
  const sel = $('fontsel');
  const prev = sel.value;
  FONTLIST = (f.fonts && f.fonts.length) ? f.fonts : ['Consolas'];
  sel.innerHTML = FONTLIST.map(n => '<option value="' + escHtml(n) + '" style="font-family:\'' + n.replace(/'/g, '') + '\'">' + escHtml(n) + '</option>').join('');
  // 首次打开：如果上一版（升级前）用过的字体还装着，就先替用户选上
  const oldFont = s.previous && s.previous.fontName ? FONTLIST.find(x => x.toLowerCase() === s.previous.fontName.toLowerCase()) : null;
  if (prev && FONTLIST.includes(prev)) sel.value = prev;
  else if (!prev && oldFont) sel.value = oldFont;

  THEMES = t.themes || [];
  ROLES = t.roles || [];
  serverCustom = s.recordedCustomColors || null;
  if (!Object.keys(curColors).length) {
    // 首次：色表取当前记录的主题；没有当前记录（如刚升级、还没重新打补丁）就取上一版记录
    const old = s.previous || {};
    const theme = s.recordedTheme || old.theme || null;
    const custom = s.recordedCustomColors || old.customColors || null;
    if (theme === 'custom' && custom) {
      for (const r of ROLES) curColors[r] = roleColor(custom, r) || '#000000';
      renderColorGrid(false);
      renderPreview();
      renderThemeSelect('custom');
      presetDirty = true;
    } else {
      renderThemeSelect(theme && theme !== 'original' ? theme : null);
      if (theme === 'original') { $('themesel').value = 'original'; loadPreset('original'); }
    }
  }
  return s;
}

/* ---------- 操作 ---------- */
$('apply').onclick = async () => {
  $('apply').disabled = true;
  $('applycustom').disabled = true;
  const r = await post('/api/apply', { font: $('fontsel').value });
  msg(r.ok
    ? (r.fontChanged
        ? '已应用字体：' + r.font + '（改动 ' + r.changed.length + ' 处，文件大小 ' + r.size + ' 字节不变）\n启动 AutoShop 查看效果。'
        : '字体已是 ' + r.font + '，无需改动。')
    : '失败：' + r.error, r.ok ? 'ok' : 'err', 'font');
  await refresh();
};

$('applycustom').onclick = async () => {
  const name = $('fontcustom').value.trim();
  if (!name) { msg('请先输入字体名。', 'warn', 'font'); return; }
  $('apply').disabled = true;
  $('applycustom').disabled = true;
  const r = await post('/api/apply', { font: name });
  msg(r.ok
    ? (r.fontChanged
        ? '已应用字体：' + r.font + (r.builtin ? '（exe 内置字符串）' : '（写入空闲区）') + '，改动 ' + r.changed.length + ' 处。'
        : '字体已是 ' + r.font + '，无需改动。')
    : '失败：' + r.error, r.ok ? 'ok' : 'err', 'font');
  await refresh();
};

$('applytheme').onclick = async () => {
  $('applytheme').disabled = true;
  const key = $('themesel').value;
  const body = { theme: key };
  if (key === 'custom') {
    const missing = ROLES.filter(r => r !== '背景' && r !== '光标' && !curColors[r]);
    if (missing.length) { msg('自定义主题缺少颜色：' + missing.join('、'), 'err', 'theme'); $('applytheme').disabled = false; return; }
    body.colors = buildColorsObject();
  }
  const r = await post('/api/apply', body);
  msg(r.ok
    ? (r.themeChanged.length
        ? '已应用配色：' + (key === 'original' ? '原始配色' : key === 'custom' ? '自定义主题' : key) + '（改动 ' + r.themeChanged.length + ' 处）\n启动 AutoShop 查看效果。'
        : '配色已是当前选择，无需改动。')
    : '失败：' + r.error, r.ok ? 'ok' : 'err', 'theme');
  await refresh();
};

$('revert').onclick = async () => {
  $('revert').disabled = true;
  const r = await post('/api/revert', { force: $('forcerevert').checked });
  if (!r.ok) msg('失败：' + r.error, 'err', 'revert');
  else if (r.alreadyOriginal) {
    msg('当前文件本来就是原始文件，无需还原。\n升级前留下的旧备份已改名归档：\n' + (r.archived || []).join('\n'), 'ok', 'revert');
  } else {
    msg('已还原。' + (r.matchesOriginal ? '哈希与原始文件一致。' : '注意：哈希与原始记录不一致，请检查。'), r.matchesOriginal === false ? 'warn' : 'ok', 'revert');
  }
  await refresh();
};

async function killAndApply(btn) {
  btn.disabled = true; btn.textContent = '结束中…';
  const r = await post('/api/apply', { kill: true, font: $('fontsel').value });
  msg(r.ok ? '已结束 AutoShop 并应用字体：' + r.font : '失败：' + r.error, r.ok ? 'ok' : 'err', 'state');
  await refresh();
}

async function reapplyPrevious(btn) {
  const p = LAST_STATE && LAST_STATE.previous;
  if (!p) return;
  const font = p.fontName || null;
  if (font && p.fontInstalled === false) {
    msg('上一版用的字体「' + font + '」现在不在已安装的字体里（被卸载或改了名）。\n请在「字体」页重新选一个；配色可以在「配色」页单独选。', 'warn', 'state');
    return;
  }
  const body = {};
  if (font) body.font = font;
  const hasColors = p.theme === 'custom' && p.customColors && Object.keys(p.customColors).length;
  if (p.theme && p.theme !== 'original' && (p.theme !== 'custom' || hasColors)) {
    body.theme = p.theme;
    if (p.theme === 'custom') body.colors = p.customColors;
  }
  if (!Object.keys(body).length) { msg('上一版没有需要重新应用的设置。', 'warn', 'state'); return; }
  btn.disabled = true; btn.textContent = '应用中…';
  const r = await post('/api/apply', body);
  if (!r.ok) { msg('失败：' + r.error, 'err', 'state'); await refresh(); return; }
  const archived = (r.archived || []).length ? '升级前的旧备份已改名归档，当前版本的原始文件已另存备份。\n' : '';
  msg('已按上一版的设置重新应用：字体 ' + (r.font || '（未改）') + ' · ' + themeName(r.theme) + '。\n' + archived + '启动 AutoShop 查看效果。', 'ok', 'state');
  await refresh();
}

/* 轮询重绘出来的按钮用事件委托绑定，免得每次重绘都要重新挂 */
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b || b.disabled) return;
  if (b.dataset.act === 'refresh') refresh();
  else if (b.dataset.act === 'kill') killAndApply(b);
  else if (b.dataset.act === 'reapply') reapplyPrevious(b);
});

refresh();
let polling = false;
setInterval(async () => {
  if (polling) return; // 上一轮还没返回就跳过，避免请求重叠
  polling = true;
  try { renderState(await api('/api/state')); } catch {} finally { polling = false; }
}, 4000);
</script>
</body>
</html>
`;
