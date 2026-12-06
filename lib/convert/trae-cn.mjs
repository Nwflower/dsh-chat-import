// lib/convert/trae-cn.mjs — Trae CN ModularData database.db 会话 → DSH 会话（纯函数）
//
// Trae CN（国内版）新版客户端把会话正文存在云端加密库
// %APPDATA%/Trae CN/ModularData/ai-agent/database.db（SQLCipher v4，见
// sources/trae-cn.mjs 的解密与 key 来源）。库内 schema：
//   chat_session(session_id TEXT, project_id TEXT, created_at/updated_at/deleted_at
//     秒级 bigint, session_title, session_type, …)
//   chat_message(id, session_id, message_id, message_type 'general'|'task',
//     message_role, message_index 排序键, created_at/updated_at 秒级, …)
//   chat_message_general.content = [{type:'text', text_content}]        ← 用户正文
//   chat_message_task.content = {task_id, messages:[{type:'plan_item',
//     plan_item:{thought, reasoning_content, tool_call_info:{name, params}, …}}]} ← 助手侧
//   project(project_id, absolute_path)                                  ← 会话目录
// 助手正文取 tool_call_info.name === 'finish' 的 plan_item 之 params.summary；思考取
// reasoning_content / thought。其余 plan_item（工具调用细节）不带成对结果，不进转录
// （与 trae.mjs 同一处理理由：孤立的工具参数是噪音）。
//
// 不读盘、不依赖宿主服务；未知字段不整对象转储，避免把内部元数据写进会话。

import { convertOpencodeSession } from './opencode.mjs'

const PLAN_THOUGHT_KEYS = ['reasoning_content', 'thought']
const PLAN_FINISH_TOOL = 'finish'

function stringValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function parseJsonContent(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function secondsToMs(value) {
  const num = typeof value === 'number' ? value : Number(stringValue(value))
  if (!Number.isFinite(num) || num <= 0) return undefined
  // Trae CN 全库时间为秒级 bigint（实测 2026-08 ~ 2026-11 均为 1.7e9 量级）。
  return num < 100000000000 ? Math.trunc(num * 1000) : Math.trunc(num)
}

export function normalizeTraeCnSummary(row) {
  const id = stringValue(row.session_id ?? row.id)
  if (!id) return null
  const createdAt = secondsToMs(row.created_at)
  return {
    id,
    title: stringValue(row.session_title) || undefined,
    directory: stringValue(row.directory) || undefined,
    createdAt,
    lastActiveAt: secondsToMs(row.updated_at) ?? createdAt,
  }
}

function textPartsFromGeneral(content) {
  const value = parseJsonContent(content)
  if (!Array.isArray(value)) return []
  const parts = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    if (item.type !== 'text' && item.type !== undefined) continue
    const text = stringValue(item.text_content ?? item.text)
    if (text) parts.push({ type: 'text', text })
  }
  return parts
}

function planText(planItem) {
  if (!planItem || typeof planItem !== 'object') return null
  const tool = planItem.tool_call_info && typeof planItem.tool_call_info === 'object' ? planItem.tool_call_info : null
  const toolName = stringValue(tool && tool.name)
  if (toolName === PLAN_FINISH_TOOL) {
    const params = tool.params && typeof tool.params === 'object' ? tool.params : null
    const summary = stringValue(params && params.summary)
    return summary ? { kind: 'reply', text: summary } : null
  }
  for (const key of PLAN_THOUGHT_KEYS) {
    const text = stringValue(planItem[key])
    if (text) return { kind: 'thought', text }
  }
  return null
}

function textPartsFromTask(content) {
  const value = parseJsonContent(content)
  if (!value || !Array.isArray(value.messages)) return []
  const parts = []
  for (const entry of value.messages) {
    if (!entry || typeof entry !== 'object' || entry.type !== 'plan_item') continue
    const piece = planText(entry.plan_item)
    if (piece) {
      // 思考与正文都进转录，但带来源标签：finish.summary 是对用户的回复，其余是模型思考。
      parts.push({ type: 'text', text: (piece.kind === 'thought' ? '[thought] ' : '') + piece.text })
    }
  }
  return parts
}

/**
 * 把 Trae CN 的库行整理成 opencode 同构的会话对象（sources 层做行读取与 join，
 * 这里只做形状归一）。messages 已按 message_index 排序；project 目录由调用方
 * 从 project 表映射后放进 directory。
 */
export function normalizeTraeCnSession(sessionRow, messageRows = []) {
  if (!sessionRow || typeof sessionRow !== 'object') return null
  const summary = normalizeTraeCnSummary(sessionRow)
  if (!summary) return null
  const { id, title, directory, createdAt } = summary
  const messages = []
  for (const row of messageRows) {
    if (!row || typeof row !== 'object') continue
    const role = row.message_role === 'user' || row.message_type === 'general'
      ? 'user'
      : row.message_role === 'assistant' || row.message_type === 'task'
        ? 'assistant'
        : null
    if (!role) continue
    const parts = role === 'user' ? textPartsFromGeneral(row.content) : textPartsFromTask(row.content)
    if (parts.length === 0) continue
    messages.push({
      id: stringValue(row.message_id) || id + '-message-' + (row.message_index ?? messages.length),
      role,
      createdAt: secondsToMs(row.created_at),
      parts,
    })
  }
  if (messages.length === 0) return null
  return {
    id,
    title,
    directory,
    createdAt,
    model: stringValue(sessionRow.model) || undefined,
    messages,
  }
}

/**
 * 接受 sources 层归一的会话对象或其 JSON 序列化，转换沿用 opencode 引擎。
 */
export function convertTraeCnJson(raw, args = {}) {
  let value
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return convertOpencodeSession(null, args)
  }
  return convertOpencodeSession(value, { ...args, provider: 'trae-cn' })
}
