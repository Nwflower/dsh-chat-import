// lib/runtime/agy-sidecar.mjs — AGY 边栏便捷面板（零三方依赖 HTTP Sidecar）
//
// 遵循 Antigravity Sidecar 契约：
//   - 监听 ANTIGRAVITY_SIDECAR_WEB_PORT（缺失时回退 PORT 或 0）与 127.0.0.1
//   - 可选校验 ANTIGRAVITY_SIDECAR_UI_TOKEN（POST 请求检查 x-sidecar-token / ?token=）
//   - 默认同步调用 ConversationService/CreateConversation 在左侧边栏创建对应项目的可续聊会话

import { readdir, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createScanCache } from '../discovery/scan-cache.mjs'
import { serializeHandoffBundle } from '../export/handoff-bundle.mjs'
import { createAgyConversation, listAgyProjects, matchAgyProject } from './agy-conversations.mjs'
import { importSessionToCodex, listCodexImports, listDesktopProjects } from './commit-codex.mjs'
import { createAgyHandoff } from './agy-handoff.mjs'
import { discoverLocalSessions } from './node-host.mjs'
import { readSessionAsIR } from './session-reader.mjs'

export function panelHtml(target, bridge = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>导入会话</title>
<style>
  :root {
    --bg: #ffffff; --panel: #f7f8fa; --card: #ffffff; --border: #e5e7eb;
    --text: #111827; --muted: #6b7280; --primary: #2563eb; --primary-fg: #ffffff;
    --row-hover: #f3f4f6; --badge-bg: #eef2ff; --badge-fg: #3730a3;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #141518; --panel: #1b1d22; --card: #1f2228; --border: #2c303a;
      --text: #f3f4f6; --muted: #9ca3af; --primary: #3b82f6; --primary-fg: #ffffff;
      --row-hover: #252830; --badge-bg: #1e293b; --badge-fg: #93c5fd;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; background: var(--bg); color: var(--text); font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; }
  body { display: flex; flex-direction: column; overflow: hidden; }
  .tabs { display: flex; border-bottom: 1px solid var(--border); flex-shrink: 0; }
  .tab { flex: 1; text-align: center; padding: 9px 0; cursor: pointer; font-weight: 600; color: var(--muted); border-bottom: 2px solid transparent; background: none; border-top: 0; border-left: 0; border-right: 0; font-size: 13px; }
  .tab.active { color: var(--text); border-bottom-color: var(--primary); }
  .top { padding: 10px 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; flex-shrink: 0; }
  .row { display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; }
  .lbl { color: var(--muted); white-space: nowrap; font-size: 12px; }
  input, select, button { font: inherit; color: inherit; border-radius: 6px; border: 1px solid var(--border); background: var(--card); height: 28px; padding: 0 8px; }
  input { flex: 1; min-width: 0; }
  select { max-width: 100%; }
  button { cursor: pointer; padding: 0 10px; white-space: nowrap; font-weight: 500; }
  button:hover { background: var(--row-hover); }
  button.primary { background: var(--primary); border-color: var(--primary); color: var(--primary-fg); }
  button.primary:hover { filter: brightness(0.95); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .toolbar { display: flex; justify-content: space-between; align-items: center; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--panel); gap: 6px; flex-shrink: 0; }
  .toolbar-grp { display: flex; gap: 4px; align-items: center; }
  .toolbar button { height: 24px; padding: 0 8px; font-size: 12px; }
  .main { flex: 1; overflow-y: auto; padding: 6px 10px; }
  .status { padding: 5px 12px; font-size: 11.5px; color: var(--muted); border-bottom: 1px solid var(--border); background: var(--bg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; }
  .status.ok { color: #16a34a; }
  .status.err { color: #dc2626; }
  .group { margin-bottom: 8px; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--card); }
  .group-hd { display: flex; justify-content: space-between; align-items: center; padding: 6px 10px; background: var(--panel); font-weight: 600; font-size: 12px; border-bottom: 1px solid var(--border); }
  .item { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border-bottom: 1px solid var(--border); cursor: pointer; }
  .item:last-child { border-bottom: 0; }
  .item:hover { background: var(--row-hover); }
  .item input[type=checkbox] { width: 14px; height: 14px; height: auto; padding: 0; flex: 0 0 auto; margin: 0; }
  .badge { font-size: 10.5px; padding: 1px 6px; border-radius: 4px; background: var(--badge-bg); color: var(--badge-fg); font-weight: 600; flex-shrink: 0; }
  .it-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
  .it-time { font-size: 11px; color: var(--muted); flex-shrink: 0; }
  .preview-box { margin: 8px 12px 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); max-height: 210px; display: flex; flex-direction: column; flex-shrink: 0; }
  .preview-hd { display: flex; justify-content: space-between; align-items: center; font-weight: 600; margin-bottom: 6px; }
  .preview-pre { margin: 0; overflow: auto; white-space: pre-wrap; word-break: break-word; font: 11.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .pager { display: flex; justify-content: space-between; align-items: center; padding: 6px 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); flex-shrink: 0; }
  .foot { padding: 8px 12px; border-top: 1px solid var(--border); background: var(--bg); flex-shrink: 0; }
  .cta { width: 100%; height: 34px; font-size: 13px; font-weight: 600; border-radius: 8px; }
  .empty { text-align: center; color: var(--muted); padding: 28px 12px; }
  .hist-card { border: 1px solid var(--border); border-radius: 8px; padding: 9px 10px; margin-bottom: 8px; background: var(--card); }
  .hist-path { font-size: 11px; color: var(--muted); word-break: break-all; margin-top: 4px; }
</style>
</head>
<body>
  <div class="tabs">
    <button id="tab-import" class="tab active" onclick="setTab('import')">导入</button>
    <button id="tab-history" class="tab" onclick="setTab('history')">历史</button>
  </div>

  <div id="view-import" style="display:flex;flex-direction:column;flex:1;min-height:0;">
    <div class="top">
      <div class="row">
        <input id="path-in" placeholder="从本机路径（文件或目录）导入...">
        <button onclick="previewPath()">预览</button>
      </div>
      <div class="row">
        <span class="lbl">从</span>
        <select id="fmt" onchange="page=1;loadScan(false)" style="flex:1;min-width:0;">
          <option value="">全部来源</option>
          <option value="codex">Codex</option>
          <option value="antigravity">Antigravity</option>
          <option value="grokbuild">Grok Build</option>
          <option value="opencode">opencode</option>
          <option value="claude">Claude Code</option>
          <option value="dsh4">DSH (V4)</option>
          <option value="dsh">DSH (V3)</option>
          <option value="cursor">Cursor</option>
          <option value="gemini">Gemini CLI</option>
          <option value="kimi">Kimi</option>
        </select>
        <span class="lbl">导入到</span>
        <select id="target" onchange="syncTarget()" style="flex:1.15;min-width:0;">
          <option value="codex"${target === 'codex' ? ' selected' : ''}>Codex 原生会话</option>
${bridge ? '' : `          <option value="conversation"${target === 'codex' ? '' : ' selected'}>AGY 左侧会话 + 交接包</option>
          <option value="handoff-only">仅交接包 (.handoff.md)</option>`}
        </select>
      </div>
      <div class="row">
        <span class="lbl">归入项目</span>
        <select id="desktop-project" aria-label="Codex 项目" onchange="syncTarget()" style="display:none;flex:1;min-width:0">
          <option value="">仅指定工作区路径</option>
        </select>
        <input id="cwd" placeholder="默认沿用来源工作区，或输入项目绝对路径" style="display:none;flex:1;min-width:0">
        <select id="proj" style="flex:1;min-width:0;">
          <option value="auto">按工作区自动匹配</option>
        </select>
      </div>
      <div class="row">
        <input id="q" placeholder="搜索标题 / 工作区 / 路径..." onkeydown="if(event.key==='Enter'){page=1;loadScan(false)}">
        <button class="primary" onclick="page=1;loadScan(false)">搜索</button>
        <button onclick="clearSearch()">清除</button>
      </div>
    </div>

    <div class="toolbar">
      <div class="toolbar-grp">
        <button onclick="selectVisible(true)">全选</button>
        <button onclick="selectVisible(false)">清空</button>
        <button onclick="loadScan(true)">刷新</button>
      </div>
      <div class="toolbar-grp">
        <button id="sort-btn" onclick="toggleSort()">排序: 时间</button>
      </div>
    </div>

    <div id="status" class="status">正在加载本地会话...</div>
    <div id="preview-wrap" class="preview-box" style="display:none;">
      <div class="preview-hd">
        <span id="preview-title">会话预览</span>
        <button onclick="selectPreview()">加入所选</button>
        <button onclick="closePreview()" style="height:22px;padding:0 8px;">关闭</button>
      </div>
      <pre id="preview-pre" class="preview-pre"></pre>
    </div>

    <div id="list" class="main"></div>

    <div class="pager">
      <div class="toolbar-grp">
        <button onclick="goPage(-1)">&lt;</button>
        <span id="page-info">第 1/1 页</span>
        <button onclick="goPage(1)">&gt;</button>
      </div>
      <span id="total-info">共 0 个</span>
      <select id="page-size" onchange="page=1;renderList()" style="height:24px;">
        <option value="50" selected>每页 50</option>
        <option value="200">每页 200</option>
        <option value="500">每页 500</option>
      </select>
    </div>

    <div class="foot">
      <button id="cta" class="primary cta" disabled onclick="importSelected()">导入所选 (0)</button>
    </div>
  </div>

  <div id="view-history" class="main" style="display:none;"></div>

<script>
${bridge || 'const panelRequest = window.fetch.bind(window);'}
const URL_TOKEN = new URLSearchParams(location.search).get('token') || location.hash.slice(1);
let preview;
let busy = false;
function selectPreview() {
  selected.set(keyOf(preview), preview);
  closePreview();
  updateCta();
  renderList();
}
function syncTarget() {
  const codex = document.getElementById('target').value === 'codex';
  document.getElementById('proj').style.display = codex ? 'none' : '';
  const desktop = document.getElementById('desktop-project');
  desktop.style.display = codex && desktop.options.length > 1 ? '' : 'none';
  document.getElementById('cwd').style.display = codex && !desktop.value ? '' : 'none';
  if (codex && desktop.options.length === 1) loadDesktopProjects();
  closePreview();
}
let allSessions = [];
let selected = new Map();
let page = 1;
let sortBy = 'time';

function headersWithToken(extra) {
  const h = Object.assign({}, extra || {});
  if (URL_TOKEN) h['x-sidecar-token'] = URL_TOKEN;
  return h;
}
function setStatus(msg, cls) {
  const el = document.getElementById('status');
  el.textContent = msg;
  el.className = 'status' + (cls ? ' ' + cls : '');
}
function setTab(tab) {
  document.getElementById('tab-import').classList.toggle('active', tab === 'import');
  document.getElementById('tab-history').classList.toggle('active', tab === 'history');
  document.getElementById('view-import').style.display = tab === 'import' ? 'flex' : 'none';
  document.getElementById('view-history').style.display = tab === 'history' ? 'block' : 'none';
  if (tab === 'history') loadHistory();
}
function clearSearch() {
  document.getElementById('q').value = '';
  document.getElementById('fmt').value = '';
  page = 1;
  loadScan(false);
}
function toggleSort() {
  sortBy = sortBy === 'time' ? 'path' : 'time';
  document.getElementById('sort-btn').textContent = '排序: ' + (sortBy === 'time' ? '时间' : '路径');
  renderList();
}
function relTime(ms) {
  if (!ms) return '';
  const diff = Math.max(0, Date.now() - ms);
  const m = Math.floor(diff / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  return new Date(ms).toISOString().slice(0, 10);
}
function keyOf(s) {
  return (s.format || '') + '|' + (s.sourcePath || '') + '|' + (s.sessionId || '');
}
function updateCta() {
  const btn = document.getElementById('cta');
  btn.textContent = '导入所选 (' + selected.size + ')';
  btn.disabled = busy || selected.size === 0;
}
function selectVisible(checked) {
  const pageItems = currentSlice();
  for (const s of pageItems) {
    const k = keyOf(s);
    if (checked) selected.set(k, s);
    else selected.delete(k);
  }
  updateCta();
  renderList();
}
function goPage(delta) {
  const totalPages = Math.max(1, Math.ceil(sortedSessions().length / pageSize()));
  page = Math.min(totalPages, Math.max(1, page + delta));
  renderList();
}
function pageSize() { return Number(document.getElementById('page-size').value) || 50; }
function sortedSessions() {
  const copy = allSessions.slice();
  if (sortBy === 'path') {
    copy.sort((a, b) => String(a.sourcePath || '').localeCompare(String(b.sourcePath || '')));
  } else {
    copy.sort((a, b) => (b.lastActiveAt || b.createdAt || 0) - (a.lastActiveAt || a.createdAt || 0));
  }
  return copy;
}
function currentSlice() {
  const sz = pageSize();
  const list = sortedSessions();
  const start = (page - 1) * sz;
  return list.slice(start, start + sz);
}
function closePreview() {
  document.getElementById('preview-wrap').style.display = 'none';
}
async function loadDesktopProjects() {
  const select = document.getElementById('desktop-project');
  try {
    const res = await panelRequest('./api/codex-projects', { headers: headersWithToken() });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    if (!data.projects.length || select.options.length > 1) return;
    for (const project of data.projects) {
      select.add(new Option(project.name + ' · ' + project.path + ' · ' + project.id.slice(0, 8), project.id));
    }
    syncTarget();
  } catch (err) {
    setStatus('读取项目失败 ' + err.message, 'err');
  }
}
async function loadProjects() {
  try {
    const res = await panelRequest('./api/projects', { cache: 'no-store', headers: headersWithToken() });
    if (!res.ok) return;
    const data = await res.json();
    const sel = document.getElementById('proj');
    for (const p of data.projects || []) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name;
      sel.appendChild(opt);
    }
  } catch {}
}
async function previewPath() {
  const p = document.getElementById('path-in').value.trim();
  if (!p) { setStatus('请输入会话文件或目录路径', 'err'); return; }
  await openPreview({ sourcePath: p, format: document.getElementById('fmt').value || undefined });
}
async function openPreview(s) {
  setStatus('正在加载预览...');
  try {
    const params = new URLSearchParams({ path: s.sourcePath });
    params.set('target', document.getElementById('target').value);
    if (s.format) params.set('format', s.format);
    if (s.sessionId) params.set('sessionId', s.sessionId);
    const res = await panelRequest('./api/read?' + params.toString(), { cache: 'no-store', headers: headersWithToken() });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    preview = s;
    document.getElementById('preview-title').textContent = (data.summary && data.summary.title) || '会话预览';
    document.getElementById('preview-pre').textContent = data.markdown || '';
    document.getElementById('preview-wrap').style.display = 'flex';
    setStatus('预览已加载', 'ok');
  } catch (err) {
    setStatus('预览失败: ' + err.message, 'err');
  }
}
let scanSequence = 0;
async function loadScan(forceRefresh) {
  const sequence = ++scanSequence;
  setStatus('正在扫描本地会话...');
  try {
    const params = new URLSearchParams({ limit: '500' });
    const q = document.getElementById('q').value.trim();
    const fmt = document.getElementById('fmt').value;
    if (q) params.set('query', q);
    if (fmt) params.set('format', fmt);
    if (forceRefresh) params.set('refresh', '1');
    const res = await panelRequest('./api/scan?' + params.toString(), { cache: 'no-store', headers: headersWithToken() });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
    if (sequence !== scanSequence) return;
    allSessions = data.sessions || [];
    const totalPages = Math.max(1, Math.ceil(allSessions.length / pageSize()));
    if (page > totalPages) page = totalPages;
    renderList();
    setStatus('已扫描共 ' + (data.total ?? allSessions.length) + ' 个会话（当前显示 ' + allSessions.length + ' 个）', '');
  } catch (err) {
    if (sequence !== scanSequence) return;
    setStatus('扫描失败: ' + err.message, 'err');
  }
}
function renderList() {
  const sorted = sortedSessions();
  const sz = pageSize();
  const totalPages = Math.max(1, Math.ceil(sorted.length / sz));
  const slice = currentSlice();
  document.getElementById('page-info').textContent = '第 ' + page + '/' + totalPages + ' 页';
  document.getElementById('total-info').textContent = '共 ' + sorted.length + ' 个';
  const box = document.getElementById('list');
  box.innerHTML = '';
  if (slice.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = '没有匹配的本地会话';
    box.appendChild(empty);
    return;
  }
  const groups = new Map();
  for (const s of slice) {
    const g = s.project || s.cwd || s.format || 'other';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(s);
  }
  for (const [gName, items] of groups) {
    const card = document.createElement('div');
    card.className = 'group';
    const hd = document.createElement('div');
    hd.className = 'group-hd';
    hd.innerHTML = '<span></span><span></span>';
    hd.firstChild.textContent = gName;
    hd.lastChild.textContent = items.length + ' 个会话';
    card.appendChild(hd);
    for (const s of items) {
      const k = keyOf(s);
      const row = document.createElement('div');
      row.className = 'item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(k);
      cb.onclick = (e) => {
        e.stopPropagation();
        if (cb.checked) selected.set(k, s);
        else selected.delete(k);
        updateCta();
      };
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = s.format;
      const title = document.createElement('span');
      title.className = 'it-title';
      title.textContent = s.title || s.sessionId || '(无标题)';
      title.title = s.sourcePath || '';
      const tm = document.createElement('span');
      tm.className = 'it-time';
      tm.textContent = relTime(s.lastActiveAt || s.createdAt);
      row.onclick = () => openPreview(s);
      row.append(cb, badge, title, tm);
      card.appendChild(row);
    }
    box.appendChild(card);
  }
}
async function importSelected() {
  const items = Array.from(selected.values());
  if (busy || items.length === 0) return;
  busy = true;
  const cwd = document.getElementById('cwd').value.trim() || undefined;
  const errors = [];
  const mode = document.getElementById('target').value;
  const projectId = mode === 'codex' ? document.getElementById('desktop-project').value || undefined : document.getElementById('proj').value;
  const threadIds = [];
  const btn = document.getElementById('cta');
  btn.disabled = true;
  let ok = 0;
  let convOk = 0;
  let lastProj = '';
  let lastPath = '';
  let warnMsg = '';
  for (let i = 0; i < items.length; i++) {
    const s = items[i];
    setStatus('正在导入会话 (' + (i + 1) + '/' + items.length + ')...');
    try {
      const res = await panelRequest(mode === 'codex' ? './api/codex' : './api/handoff', {
        method: 'POST',
        headers: headersWithToken({ 'content-type': 'application/json' }),
        body: JSON.stringify({ path: s.sourcePath, format: s.format, sessionId: s.sessionId || undefined, title: s.title || undefined, mode, projectId, cwd: mode === 'codex' ? cwd : undefined }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || ('HTTP ' + res.status));
      ok += 1;
      if (mode === 'codex' && projectId && data.projectId === projectId && data.sessionId) threadIds.push(data.sessionId);
      lastPath = data.resumeCommand || data.markdownPath;
      if (data.warnings?.length) warnMsg = data.warnings.map(w => w.target + ' ' + w.reason).join(' · ');
      if (data.conversation && data.conversation.id) {
        convOk += 1;
        lastProj = data.conversation.projectName || data.conversation.projectId || '';
      } else if (data.conversationError || data.conversationWarning) {
        warnMsg = data.conversationError || data.conversationWarning;
      }
      selected.delete(keyOf(s));
    } catch (err) {
      errors.push((s.title || s.sourcePath) + ' ' + err.message);
    }
  }
  let placement = '';
  if (threadIds.length) {
    try {
      const batch = { projectId, threadIds };
      ${bridge ? 'await requestPlacement(batch);' : `const res = await panelRequest('./api/placement', {
        method: 'POST', headers: headersWithToken({ 'content-type': 'application/json' }), body: JSON.stringify(batch)
      });
      if (!res.ok) throw new Error((await res.json()).error);`}
      placement = '已请求 Desktop 归入项目，请在对话中查看结果';
    } catch (err) {
      warnMsg = '项目归属待处理 ' + err.message;
    }
  }
  busy = false;
  updateCta();
  renderList();
  if (errors.length) {
    setStatus('成功 ' + ok + '，失败 ' + errors.length + '（保留勾选）' + errors[0], 'err');
  } else if (mode === 'codex') {
    setStatus('已写入 ' + ok + ' 个 Codex 会话 · ' + (warnMsg ? warnMsg : placement || lastPath), warnMsg ? 'err' : 'ok');
  } else if (convOk > 0) {
    setStatus('已导入 ' + convOk + ' 个会话到左侧边栏' + (lastProj ? ' [' + lastProj + ']' : '') + (warnMsg ? '（部分提示: ' + warnMsg + '）' : ''), 'ok');
  } else if (warnMsg) {
    setStatus('已生成 ' + ok + ' 个交接包，但未创建左侧会话: ' + warnMsg, 'err');
  } else {
    setStatus('已生成 ' + ok + ' 个交接包: ' + lastPath, 'ok');
  }
}
async function loadHistory() {
  const box = document.getElementById('view-history');
  box.innerHTML = '<div class="empty">正在读取导入历史...</div>';
  try {
    const res = await panelRequest('./api/history', { cache: 'no-store', headers: headersWithToken() });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    const items = data.items || [];
    box.innerHTML = '';
    if (items.length === 0) {
      box.textContent = data.warning || '暂无导入记录';
      return;
    }
    if (data.warning) box.textContent = data.warning;
    for (const h of items) {
      const c = document.createElement('div');
      c.className = 'hist-card';
      c.innerHTML = '<div style="font-weight:600"></div><div class="hist-path"></div>';
      const meta = [h.sourceFormat, h.projectName].filter(Boolean).join(' · ');
      c.children[0].textContent = (h.title || h.name) + (meta ? ' [' + meta + ']' : '');
      c.children[1].textContent = h.resumeCommand
        ? [h.resumeCommand, h.rolloutPath, h.warning].filter(Boolean).join(' · ')
        : (h.conversationId ? ('AGY 会话 ID: ' + h.conversationId + ' | ') : '') + h.markdownPath;
      box.appendChild(c);
    }
  } catch (err) {
    box.textContent = '读取失败: ' + err.message;
  }
}
syncTarget();
${bridge ? '' : 'loadProjects();'}
loadScan(false);
</script>
</body>
</html>`
}

const NO_STORE_JSON = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

function sendJson(res, status, obj) {
  res.writeHead(status, NO_STORE_JSON)
  res.end(JSON.stringify(obj))
}

async function readBody(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw ? JSON.parse(raw) : {}
}

function isTokenValid(req, url, expectedToken) {
  if (!expectedToken) return true
  const provided = req.headers['x-sidecar-token'] || url.searchParams.get('token')
  return provided === expectedToken
}

async function collectScratchHistory(home) {
  const dir = join(home, '.gemini', 'antigravity', 'scratch', 'dsh-chat-import-handoffs')
  try {
    const names = await readdir(dir)
    const out = []
    for (const name of names) {
      if (!name.endsWith('.handoff.md')) continue
      const full = join(dir, name)
      const st = await stat(full).catch(() => null)
      out.push({ name, markdownPath: full, mtimeMs: st ? st.mtimeMs : 0 })
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs)
  } catch {
    return []
  }
}

export function startAgySidecar(options = {}) {
  const host = options.host || '127.0.0.1'
  const port = options.port !== undefined
    ? options.port
    : (Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0) || 0)
  const token = options.token !== undefined
    ? options.token
    : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN
  const lsAddress = options.lsAddress !== undefined
    ? options.lsAddress
    : process.env.ANTIGRAVITY_LS_ADDRESS
  const csrfToken = options.csrfToken !== undefined
    ? options.csrfToken
    : process.env.ANTIGRAVITY_CSRF_TOKEN
  const home = options.home || homedir()
  const projectsDir = options.projectsDir
  const scanCache = createScanCache()
  const history = []

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`)
      if ((req.method !== 'GET' || (options.target === 'codex' && url.pathname.startsWith('/api/'))) && !isTokenValid(req, url, token)) {
        sendJson(res, 401, { error: 'unauthorized' })
        return
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, { ok: true })
        return
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        })
        res.end(panelHtml(options.target))
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/codex-projects') {
        sendJson(res, 200, { projects: token && options.onPlacement ? await listDesktopProjects(options) : [] })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/placement') {
        const { projectId, threadIds } = await readBody(req)
        if (!token || !options.onPlacement || !projectId || !Array.isArray(threadIds) || !threadIds.length ||
            !threadIds.every(id => history.some(h => h.sessionId === id && h.projectId === projectId))) {
          sendJson(res, 400, { error: '请从 Codex 对话打开面板并选择本批会话' })
          return
        }
        options.onPlacement({ projectId, threadIds })
        sendJson(res, 200, { requested: true })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/projects') {
        const projects = await listAgyProjects({ home, projectsDir })
        sendJson(res, 200, { projects, connected: Boolean(lsAddress && csrfToken) })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/scan') {
        const limit = Number(url.searchParams.get('limit')) || 200
        if (url.searchParams.get('refresh') === '1') scanCache.clear()
        const out = await discoverLocalSessions({
          format: url.searchParams.get('format') || undefined,
          query: url.searchParams.get('query') || undefined,
          limit,
          home, env: options.env, cache: scanCache,
        })
        sendJson(res, 200, out)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/read') {
        const p = url.searchParams.get('path')
        const format = url.searchParams.get('format') || undefined
        const sessionId = url.searchParams.get('sessionId') || undefined
        const read = await readSessionAsIR({ path: p, format, sessionId })
        const bundle = serializeHandoffBundle(read.ir, { targetAgent: url.searchParams.get('target') === 'codex' ? 'codex' : 'antigravity', maxTurns: 3 })
        sendJson(res, 200, { summary: bundle.summary, markdown: bundle.markdown })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/codex') {
        if (!req.headers['content-type']?.startsWith('application/json') ||
            (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host)) {
          sendJson(res, 403, { error: 'Expected local JSON request' })
          return
        }
        const { path, format, sessionId, cwd, projectId } = await readBody(req)
        const out = await importSessionToCodex({ home, env: options.env, codexHome: options.codexHome, path, format, sessionId, cwd, projectId })
        history.unshift({
          sessionId: out.sessionId, projectId: out.projectId, title: out.summary.title, sourceFormat: out.summary.sourceAgent, projectName: 'Codex',
          rolloutPath: out.rolloutPath, resumeCommand: out.resumeCommand,
          warning: out.warnings.map(w => w.reason).join(' · '),
        })
        sendJson(res, 200, out)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/handoff') {
        const body = await readBody(req)
        const out = await createAgyHandoff({
          path: body.path,
          format: body.format,
          sessionId: body.sessionId,
          targetCwd: body.cwd,
          dryRun: false,
        })
        const wantConversation = body.mode !== 'handoff-only' && body.createConversation !== false
        let conversation = null
        let conversationWarning
        let conversationError

        if (wantConversation) {
          if (lsAddress && csrfToken) {
            try {
              const projects = await listAgyProjects({ home, projectsDir })
              let targetProj = null
              if (body.projectId && body.projectId !== 'auto') {
                targetProj = projects.find((p) => p.id === body.projectId) || { id: body.projectId, name: body.projectId }
              } else {
                targetProj = matchAgyProject(out.summary?.cwd, projects)
              }
              const created = await createAgyConversation({
                lsAddress,
                csrfToken,
                projectId: targetProj ? targetProj.id : undefined,
                title: (typeof body.title === 'string' && body.title.trim()) || out.summary?.title || `Imported (${out.sourceFormat})`,
                sourceFormat: out.sourceFormat,
                handoff: out,
              })
              conversation = {
                id: created.id,
                projectId: created.projectId,
                projectName: targetProj ? targetProj.name : null,
                title: created.title,
              }
            } catch (err) {
              conversationError = String((err && err.message) || err)
            }
          } else {
            conversationWarning = '未检测到 Antigravity Language Server 连接，仅生成本地交接包'
          }
        }

        history.unshift({
          name: out.markdownPath.split(/[\\/]/).pop(),
          title: (conversation && conversation.title) || out.summary?.title || '',
          sourceFormat: out.sourceFormat,
          markdownPath: out.markdownPath,
          conversationId: conversation ? conversation.id : null,
          projectName: conversation ? conversation.projectName : null,
          mtimeMs: Date.now(),
        })
        sendJson(res, 200, {
          ...out,
          conversation,
          ...(conversationWarning ? { conversationWarning } : {}),
          ...(conversationError ? { conversationError } : {}),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/history') {
        const disk = await collectScratchHistory(home)
        const seen = new Set(history.map((h) => h.markdownPath))
        const items = [...history, ...disk.filter((d) => !seen.has(d.markdownPath))]
        let warning
        try {
          const paths = new Set(history.map(h => h.rolloutPath))
          const codex = await listCodexImports(options)
          items.push(...codex.filter(h => !paths.has(h.rolloutPath)))
        } catch (err) {
          warning = 'Codex 历史读取失败 ' + err.message
        }
        sendJson(res, 200, { items, warning })
        return
      }
      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      sendJson(res, 500, { error: String((err && err.message) || err) })
    }
  })

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const boundPort = server.address()?.port ?? port
      console.log(`[sidecar] listening on ${host}:${boundPort}`)
      resolve(server)
    })
  })
}
