// lib/convert/joyclaw.mjs — JoyClaw 会话 JSONL → DSH 会话（纯函数）
//
// JoyClaw 0.2.1（Electron）内置 openclaw 2026.4.15，而 openclaw 的会话持久化又直接落在
// @mariozechner/pi-coding-agent（本机 0.66.1）的 SessionManager 上：把 OPENCLAW_STATE_DIR 指到
// <userData>/state（Windows 默认 %APPDATA%/JoyClaw/state）后，转录在
// <state>/agents/<agentId>/sessions/*.jsonl，与同目录 sessions.json（openclaw 会话索引，
// 提供 displayName 标题）共存。
//
// 落盘条目 = pi 家族 v3（用本机同一 SessionManager 实跑取证）：
//   - 首行 { type:"session", version:3, id, timestamp, cwd, parentSession? }；
//   - 其余 { type:"message", id, parentId, timestamp, message:{ role, content } }，条目经
//     id/parentId 组成树——assistant 正文块用 {type:"toolCall", id, name, arguments}、
//     {type:"thinking"}、{type:"text"}、{type:"image"}；工具结果是独立条目
//     { role:"toolResult", toolCallId, content, isError }；另有 model_change(modelId)、
//     compaction(summary, firstKeptEntryId)、session_info(name) 等元数据条目。
// 这套词汇与仓库既有 pi / omp 完全同源，且 pi 0.66.1 的 compaction/branch 摘要注入模板就是
// lib/convert/pi.mjs 逐字重建的那份——因此按 docs/architecture.md D21 直接以 PI_PROFILE 为基准，
// 只覆盖产品身份（provider / idArg / 工具 id 前缀）与标题优先级，转换实现不复制、也不误接
// openclaw 的 Claude 形态引擎。
//
// 与 openclaw 侧的区别（易踩）：openclaw 的 ~/.openclaw 转录是 Claude 形态
// （tool_use / tool_result / tool_use_id），JoyClaw 走的是 pi 形态（toolCall / toolResult /
// toolCallId）——词汇不同，不能共用转换器，故 JoyClaw 归 pi 家族而非 openclaw 家族。
// args：sourcePath / sessionId / budget / displayName / fullHistory 透传；joyclawId 可选
// （sourceId 兜底，导入侧传文件 stem，仅在缺 session 头 id 时生效）。

import { convertPiFamilyJsonl } from './pi-family.mjs'
import { PI_PROFILE } from './pi.mjs'

// 活动路径上 pi 自己的改名条目（session_info.name）——无 displayName 时的标题来源。
const sessionInfoTitle = (item) => (item.type === 'session_info' && typeof item.name === 'string' && item.name.trim()
  ? item.name.trim()
  : undefined)

/**
 * JoyClaw 转录 → DSH 会话事件。标题优先级 displayName（sessions.json 索引，导入侧派生）
 * > header.title > session_info.name：pi-family 在树遍历前用 initialTitle 定基准、再用
 * titleOf 沿活动路径覆盖，故有 displayName 时把 titleOf 置空以钉死索引标题（与 openclaw /
 * cherrystudio 的 displayName 权威口径一致），无 displayName 时保留 pi 的 session_info 行为。
 */
export function convertJoyclawJson(raw, args = {}) {
  const displayName = typeof args.displayName === 'string' && args.displayName.trim() ? args.displayName.trim() : undefined
  const profile = {
    ...PI_PROFILE,
    provider: 'joyclaw',
    skipReason: 'not a JoyClaw session (no session header)',
    idArg: 'joyclawId',
    toolCallIdPrefix: 'joyclaw',
    initialTitle: (header) => displayName
      || (typeof header.title === 'string' && header.title.trim() ? header.title.trim() : undefined),
    titleOf: displayName ? () => undefined : sessionInfoTitle,
  }
  return convertPiFamilyJsonl(raw, args, profile)
}
