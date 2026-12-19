import { panelHtml } from '../runtime/agy-sidecar.mjs'

export const panelResource = {
  uri: 'ui://dsh-chat-import/panel.html',
  name: 'Chat Import',
  mimeType: 'text/html;profile=mcp-app',
}

// Runs inside the MCP Apps sandbox. Only the parent bridge receives requests.
// A lost write response is never retried automatically.
const bridge = `
const pending = new Map();
let sequence = 0;
function send(message) {
  window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
}
function rpc(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('宿主响应超时，请先检查导入历史'));
    }, 120000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
window.addEventListener('message', event => {
  const msg = event.data;
  if (event.source !== window.parent || !msg || msg.jsonrpc !== '2.0') return;
  if (msg.method === 'ui/resource-teardown' || msg.method === 'ping') {
    send({ id: msg.id, result: {} });
    return;
  }
  if (msg.method || !pending.has(msg.id)) return;
  const request = pending.get(msg.id);
  pending.delete(msg.id);
  clearTimeout(request.timer);
  if (msg.error) request.reject(new Error(msg.error.message));
  else request.resolve(msg.result);
});
const ready = rpc('ui/initialize', {
  appInfo: { name: 'dsh-chat-import', version: '1.0.0' },
  appCapabilities: {}, protocolVersion: '2026-01-26'
}).then(() => {
  send({ method: 'ui/notifications/initialized', params: {} });
  send({ method: 'ui/notifications/size-changed', params: { height: 680 } });
});
async function requestPlacement(batch) {
  const text = '请在 Codex Desktop 依次打开以下已导入的本机会话，调用 move_thread_to_project 归入指定项目，并逐条核对归属。仅处理所列 ID。' + JSON.stringify(batch);
  const response = await rpc('ui/message', { role: 'user', content: [{ type: 'text', text }] });
  if (response?.isError) throw new Error('宿主未接受项目归属请求');
}
const recent = new Map();
async function panelRequest(route, init) {
  await ready;
  const url = new URL(route, 'https://panel.invalid/');
  const args = Object.fromEntries(url.searchParams);
  let name, input;
  switch (url.pathname) {
    case '/api/codex-projects':
      name = 'chat_import_projects';
      input = {};
      break;
    case '/api/scan':
      name = 'chat_import_scan';
      input = { format: args.format, query: args.query, limit: 500 };
      break;
    case '/api/read':
      name = 'chat_import_read';
      input = { path: args.path, format: args.format, sessionId: args.sessionId, mode: 'summary', target: 'codex' };
      break;
    case '/api/codex': {
      name = 'chat_import_codex';
      const { path, format, sessionId, cwd, projectId } = JSON.parse(init.body);
      input = { path, format, sessionId, cwd, projectId, dryRun: false };
      break;
    }
    case '/api/history':
      name = 'chat_import_history';
      input = {};
      break;
    default: throw new Error('不支持的操作');
  }
  const result = await rpc('tools/call', { name, arguments: JSON.parse(JSON.stringify(input)) });
  const text = result.content?.[0]?.text;
  if (result.isError) throw new Error(text || '操作失败');
  const data = result.structuredContent || JSON.parse(text);
  if (name === 'chat_import_read') data.markdown = data.markdownPreview;
  if (name === 'chat_import_codex') {
    recent.set(data.rolloutPath, { title: data.summary.title, sourceFormat: data.summary.sourceAgent,
      projectName: 'Codex', rolloutPath: data.rolloutPath, resumeCommand: data.resumeCommand,
      warning: data.warnings.map(w => w.reason).join(' · ') });
  }
  if (name === 'chat_import_history') {
    data.items = [...Array.from(recent.values()).reverse(), ...data.items.filter(h => !recent.has(h.rolloutPath))];
  }
  return { ok: true, json: async () => data };
}
`

export function readPanel() {
  return { ...panelResource, text: panelHtml('codex', bridge), _meta: { ui: { prefersBorder: true } } }
}
