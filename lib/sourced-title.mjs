// lib/sourced-title.mjs — 导入会话标题：来源 · 话题（禁止回退为工作区目录名）

import { TITLE_MAX_LEN, TITLE_ELLIPSIS, normalizeTitle } from './convert/util.mjs'

/** provider / format 短名 → 面板展示用来源标签。 */
export const SOURCE_LABEL_BY_KEY = {
  'claude-code': 'Claude',
  claude: 'Claude',
  codex: 'Codex',
  chatgpt: 'ChatGPT',
  cursor: 'Cursor',
  gemini: 'Gemini',
  antigravity: 'Antigravity',
  reasonix: 'Reasonix',
  opencode: 'OpenCode',
  opencowork: 'openCoWork',
  mimocode: 'MimoCode',
  kilocode: 'Kilo Code',
  teleagent: 'TeleAgent',
  zcode: 'ZCode',
  grokbuild: 'Grok',
  openclaw: 'OpenClaw',
  jcode: 'jcode',
  pi: 'Pi',
  omp: 'omp',
  // 事件里的 provider 名（转换器写入）→ 同一个短标签
  'oh-my-pi': 'omp',
  hermes: 'Hermes',
  kimi: 'Kimi',
  qoder: 'Qoder',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy Code',
  trae: 'Trae Work',
  'trae-cn': 'Trae CN',
  doubao: 'Doubao',
  vibe: 'Mistral Vibe',
  codearts: 'CodeArts Desktop',
  qwen: 'Qwen Work',
  // 转换器写进事件的 provider 名（二代 convertQwenChatJson 用 'qwen-work'）→ 同一标签
  'qwen-work': 'Qwen Work',
  continue: 'Continue',
  'copilot-vscode': 'Copilot VS Code',
  'copilot-cli': 'Copilot CLI',
  cline: 'Cline',
  goose: 'Goose',
  zed: 'Zed',
  crush: 'Crush',
  dsh: 'DSH',
  'local-jsonl': 'JSONL',
}

export function normalizeSourceLabel(label) {
  const s = String(label || '').trim()
  if (!s) return '未知'
  const ALIASES = {
    'Claude Code': 'Claude',
    'Codex/ChatGPT': 'Codex',
    'Gemini CLI': 'Gemini',
    'Grok Build': 'Grok',
    'Pi Coding Agent': 'Pi',
    'Qoder CLI': 'Qoder',
    'Local JSONL': 'JSONL',
    'Kimi CLI': 'Kimi',
    'pi-coding-agent': 'Pi',
  }
  return ALIASES[s] || SOURCE_LABEL_BY_KEY[s] || SOURCE_LABEL_BY_KEY[s.toLowerCase()] || s
}


export function sourceLabelFromKey(key) {
  return normalizeSourceLabel(key)
}

/** 从 session/imported 事件的 data.tool 解析来源标签。 */
export function sourceLabelFromImportedEvents(events) {
  if (!Array.isArray(events)) return null
  const imp = events.find((e) => e && e.type === 'session/imported' && e.data && typeof e.data.tool === 'string')
  return imp ? sourceLabelFromKey(imp.data.tool) : null
}

export const normalizeTitleText = normalizeTitle

/** 去掉已有「来源 · 」或「来自 来源 · 」前缀，避免重复套娃。 */
export function stripSourcedPrefix(title, sourceLabel) {
  const t = String(title ?? '').trim()
  const label = String(sourceLabel ?? '').trim()
  if (!t || !label) return t
  const plain = label + ' · '
  if (t.startsWith(plain)) return t.slice(plain.length).trim()
  const from = '来自 ' + plain
  if (t.startsWith(from)) return t.slice(from.length).trim()
  return t
}

function shortDate(createdAt) {
  const d = new Date(typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

/**
 * 生成「来源 · 话题」标题；话题未知时用「未命名 · YYYY-MM-DD」。
 * 绝不使用工作区目录名——调用方应传入已剥离装饰的首问/显式标题。
 */
export function formatSourcedTitle(sourceLabel, topic, createdAt) {
  const label = normalizeSourceLabel(sourceLabel)
  let body = normalizeTitleText(stripSourcedPrefix(topic, label))
  if (!body) body = '未命名 · ' + shortDate(createdAt)
  const combined = label + ' · ' + body
  return combined.length <= TITLE_MAX_LEN
    ? combined
    : combined.slice(0, TITLE_MAX_LEN - TITLE_ELLIPSIS.length) + TITLE_ELLIPSIS
}

/** 在转换结果上钉住 session/title 事件（全量导入 / 覆盖刷新共用）。 */
export function pinSourcedSessionTitle(converted, sourceLabel) {
  if (!converted || !Array.isArray(converted.events)) return converted
  const label = normalizeSourceLabel(sourceLabel || sourceLabelFromImportedEvents(converted.events) || '未知')
  // 转换层给了 title（字符串，**含空串 = 明确「没有话题」**）就照用；只有完全没给
  //（undefined/null，来源本就没有标题概念）才回退首问。否则 claude 这类「首问是注入
  // 块、已判无话题」的会话会被这里重新拿注入块当标题（见 convert/claude.mjs）。
  const rawTopic = typeof converted.title === 'string'
    ? converted.title
    : ((converted.turns && converted.turns[0] && converted.turns[0].prompt) || '')
  const title = formatSourcedTitle(label, rawTopic, converted.meta && converted.meta.createdAt)
  converted.title = title
  const events = converted.events
  let idx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i] && events[i].type === 'session/title') { idx = i; break }
  }
  const data = { title, messageSeqs: [], source: { kind: 'user' } }
  if (idx >= 0) {
    events[idx] = { ...events[idx], data: { ...(events[idx].data || {}), ...data } }
  } else {
    events.push({
      type: 'session/title',
      seq: events.length,
      time: (converted.meta && converted.meta.createdAt) || Date.now(),
      data,
    })
  }
  return converted
}
