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
// 只覆盖产品身份（provider / idArg / 工具 id 前缀）与标题优先级，转换实现不复制、也不改走
// 仓库既有的 openclaw 转换器。
//
// 与 openclaw 侧的关系：两者是不同产品，按数据路径区分（发现层与本地识别都按路径签名
// 独占，互不误认）。JoyClaw 归 pi 家族、复用 PI_PROFILE 做转换。
// 已知边界：未过滤 OpenClaw 网关的 heartbeat 轮（`[OpenClaw heartbeat poll]` 正文或
// `provenance.sourceTool === 'heartbeat'`）——dci 的 openclaw / pi-family 转换器均无此过滤。
// 2026-12-27 真机 2 条 JoyClaw 转录（27 行）与 sessions.json 只读探针 0 条 heartbeat 形状，
// 故不预置过滤；若日后转录出现心跳轮，需在进入回合/首问标题前跳过。
// args：sourcePath / sessionId / budget / displayName / fullHistory 透传；joyclawId 可选
// （sourceId 兜底，导入侧传文件 stem，仅在缺 session 头 id 时生效）；sessionIndex 可选
// （导入侧 openclawDeriveArgs 透传的 sessions.json 索引 Map<sessionId, displayName>，
// 转换器按会话头 id 取标题，与发现层同口径，见下）。

import { convertPiFamilyJsonl } from './pi-family.mjs'
import { PI_PROFILE } from './pi.mjs'

// 活动路径上 pi 自己的改名条目（session_info.name）——无 displayName 时的标题来源。
const sessionInfoTitle = (item) => (item.type === 'session_info' && typeof item.name === 'string' && item.name.trim()
  ? item.name.trim()
  : undefined)

/**
 * JoyClaw 转录 → DSH 会话事件。标题口径与发现层（scanOpenclawFamily）逐字对齐：
 * 有 sessions.json 索引（导入侧 openclawDeriveArgs 透传 sessionIndex）时取
 * sessions.json[会话头 id]（头无 id 则按文件 stem，与面板同一条回退链）——命中即钉死，
 * session_info.name 不再沿活动路径覆盖；未命中则不钉任何源内标题，交给 DSH 回退首条提问
 * （面板同样是首条提问）。未传索引（直接调用 / local-jsonl 自动识别）保留 pi 原生口径：
 * displayName > header.title > session_info.name。
 */
export function convertJoyclawJson(raw, args = {}) {
  const index = args.sessionIndex instanceof Map ? args.sessionIndex : null
  const displayName = typeof args.displayName === 'string' && args.displayName.trim() ? args.displayName.trim() : undefined
  const headerTitle = (header) => (typeof header.title === 'string' && header.title.trim() ? header.title.trim() : undefined)
  const profile = {
    ...PI_PROFILE,
    provider: 'joyclaw',
    skipReason: 'not a JoyClaw session (no session header)',
    idArg: 'joyclawId',
    toolCallIdPrefix: 'joyclaw',
    stripMessageIdSuffix: true,
    initialTitle: (header) => {
      if (index) {
        const id = header && typeof header.id === 'string' && header.id ? header.id : null
        return id ? index.get(id) : displayName
      }
      return displayName || headerTitle(header)
    },
    // 有索引时标题只认索引（面板口径），无索引时 displayName 权威——都不让 session_info 覆盖；
    // 两者皆无才沿用 pi 的 session_info.name。
    titleOf: (item) => (index || displayName ? undefined : sessionInfoTitle(item)),
  }
  return convertPiFamilyJsonl(raw, args, profile)
}
