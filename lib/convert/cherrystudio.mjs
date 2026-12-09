// lib/convert/cherrystudio.mjs — Cherry Studio 的 Claude 形态转录导入
//
// Cherry Studio 把 Claude Code 会话写进自己 app data 的 .claude/projects 下，
// 记录形状与 Claude Code 同构，可直接复用 convertClaudeJsonl。同一条 assistant
// 回复（共用 requestId，缺省时用 message.id）存在两种落盘形态：
//   A) 增量前缀：随流追加多次，整条 content 逐次变长（无 apiBlockIndex）；
//   B) 按块分片：按 apiBlockIndex 把 thinking / text / tool_use 写成多条记录，
//      每条只带自己那一块（同一桶内也可能带多份流式前缀）；无 apiBlockIndex 但
//      整组都是互不重叠的单块分片时按同一口径保留。
// 折叠策略按组区分形态：带 apiBlockIndex 的组先按索引分桶、桶内留权重最大的一条，
// 再按索引升序拼回完整 content；纯增量前缀组保留权重最大的一条。丢弃的流式快照
// 计数与字符权重经 collapsedSnapshots / collapsedChars 透出，不静默吞掉。

import { parseJsonlLines } from './core.mjs'
import { convertClaudeJsonl } from './claude.mjs'

// 一条记录的内容权重：数 message.content 里的文本 / 思考 / 工具入参 / 图片等载荷长度，
// 不把 usage 等元数据算进去（快照增长的是内容载荷）。
function snapshotWeight(rec) {
  const content = rec?.message?.content
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (typeof block.text === 'string') n += block.text.length
    else if (typeof block.thinking === 'string') n += block.thinking.length
    else if (block.type === 'tool_use' && block.input !== null && typeof block.input === 'object') {
      try { n += JSON.stringify(block.input).length } catch { /* 循环引用按 0 */ }
    } else if (block.type === 'image') {
      n += typeof block.source?.data === 'string' ? block.source.data.length : 1
    } else if (typeof block.data === 'string') {
      n += block.data.length
    }
  }
  return n
}

// 快照键口径：只针对 assistant 记录——同一次请求的流式快照或按块分片共用一个键
// （requestId 优先，否则 message.id；uuid 每次写入都变，不能当键）。非 assistant
// 记录（user / system / queue-operation / attachment 等）永远不参与折叠。
function snapshotKey(rec) {
  if (!rec || typeof rec !== 'object' || rec.type !== 'assistant') return ''
  if (typeof rec.requestId === 'string' && rec.requestId) return 'req:' + rec.requestId
  const id = rec.message?.id
  if (typeof id === 'string' && id) return 'msg:' + id
  return ''
}

// 人类提问边界（非 isMeta、非 tool_result 的 user 记录）：跨轮不粘连同 id 记录
// （兼容代理/本地模型复用 message.id），同时不打断可能穿插在流式回复中的
// tool_result / isMeta / 元数据记录。
function isHumanTurnBoundary(rec) {
  if (!rec || typeof rec !== 'object' || rec.type !== 'user' || rec.isMeta === true) return false
  const content = rec.message?.content
  if (Array.isArray(content) && content.some((b) => b && b.type === 'tool_result')) return false
  return typeof content === 'string' || Array.isArray(content)
}

function blockIndexOf(rec) {
  return typeof rec?.apiBlockIndex === 'number' && Number.isFinite(rec.apiBlockIndex)
    ? rec.apiBlockIndex
    : null
}

function toContentBlocks(content) {
  if (Array.isArray(content)) return content
  if (typeof content === 'string' && content.length > 0) return [{ type: 'text', text: content }]
  return []
}

// 无 apiBlockIndex 时的单块身份：仅当整组非空记录均为单块数组且含多个不同身份
// （如 thinking / text / 不同 id 的 tool_use）时，识别为按块分片而非整条前缀快照。
function singleBlockIdentity(rec) {
  const content = rec?.message?.content
  if (!Array.isArray(content)) return null
  if (content.length === 0) return ''
  if (content.length > 1) return null
  const block = content[0]
  if (!block || typeof block !== 'object' || typeof block.type !== 'string') return null
  if (block.type === 'tool_use') {
    return typeof block.id === 'string' && block.id ? 'tool_use:' + block.id : null
  }
  return block.type
}

// 判断一个无 apiBlockIndex 的内容块是否已被已合并的块集合覆盖（同 tool_use.id，
// 或同类型文本/思考已包含该前缀），避免混合组把旧前缀重复拼进去。
function isBlockCovered(block, existing) {
  if (!block || typeof block !== 'object') return true
  if (block.type === 'tool_use' && typeof block.id === 'string' && block.id) {
    return existing.some((b) => b && b.type === 'tool_use' && b.id === block.id)
  }
  if (block.type === 'text' && typeof block.text === 'string') {
    return existing.some((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.includes(block.text))
  }
  if (block.type === 'thinking' && typeof block.thinking === 'string') {
    return existing.some((b) => b && b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.includes(block.thinking))
  }
  return false
}

// 合并一组按块分片的记录：沿用首条记录的外层时间与上下文，model 取首个非空，
// usage 与 stop_reason 取末条非空（流式末块最完整），content 按桶序拼接。
function mergeGroupRecord(entries, mergedContent, stripBlockIndex) {
  const base = entries[0].rec
  let model = base.message?.model
  let usage = base.message?.usage
  let stopReason = base.message?.stop_reason
  for (const { rec } of entries) {
    const m = rec.message
    if (!m || typeof m !== 'object') continue
    if (!model && typeof m.model === 'string' && m.model) model = m.model
    if (m.usage && typeof m.usage === 'object') usage = m.usage
    if (m.stop_reason !== undefined && m.stop_reason !== null) stopReason = m.stop_reason
  }
  const message = { ...(base.message || {}), content: mergedContent }
  if (model) message.model = model
  if (usage) message.usage = usage
  if (stopReason !== undefined) message.stop_reason = stopReason
  const merged = { ...base, message }
  if (stripBlockIndex) delete merged.apiBlockIndex
  return merged
}

// 组内按权重选优（同权重取较晚记录：末次刷写常补齐 usage / stop_reason / signature）。
function pickBest(list) {
  let best = list[0]
  const dropped = []
  for (let i = 1; i < list.length; i += 1) {
    const cur = list[i]
    if (cur.weight >= best.weight) {
      dropped.push(best)
      best = cur
    } else {
      dropped.push(cur)
    }
  }
  return { best, dropped }
}

// 解析单组记录：返回 { emitIdx, record, droppedCount, droppedChars }。
function resolveGroup(entries) {
  if (entries.length === 1) {
    return { emitIdx: entries[0].idx, record: entries[0].rec, droppedCount: 0, droppedChars: 0 }
  }
  const indexed = []
  const unindexed = []
  for (const e of entries) {
    if (blockIndexOf(e.rec) !== null) indexed.push(e)
    else unindexed.push(e)
  }

  let droppedCount = 0
  let droppedChars = 0
  const drop = (list) => {
    for (const d of list) {
      droppedCount += 1
      droppedChars += d.weight
    }
  }

  // 形态 B：组内带 apiBlockIndex → 按索引分桶，桶内留最长，再按索引升序拼回 content。
  if (indexed.length > 0) {
    const buckets = new Map()
    for (const e of indexed) {
      const idx = blockIndexOf(e.rec)
      if (!buckets.has(idx)) buckets.set(idx, [])
      buckets.get(idx).push(e)
    }
    const sortedKeys = [...buckets.keys()].sort((a, b) => a - b)
    const mergedContent = []
    for (const k of sortedKeys) {
      const { best, dropped } = pickBest(buckets.get(k))
      drop(dropped)
      mergedContent.push(...toContentBlocks(best.rec.message?.content))
    }
    // 混合组兜底：同组若夹杂不带 apiBlockIndex 的记录，未被桶覆盖的块保留，已覆盖或空壳计作折叠。
    if (unindexed.length > 0) {
      const { best, dropped } = pickBest(unindexed)
      drop(dropped)
      const extra = toContentBlocks(best.rec.message?.content).filter((b) => !isBlockCovered(b, mergedContent))
      if (extra.length > 0) {
        mergedContent.push(...extra)
      } else {
        droppedCount += 1
        droppedChars += best.weight
      }
    }
    // 放在组的首条位置：流式工具执行可能把早期 tool_use 的 tool_result 写在后续分片之前，
    // 放首条位置保证全部 tool_use 仍先于其 tool_result 出现。
    const record = mergeGroupRecord(entries, mergedContent, sortedKeys.length > 1 || unindexed.length > 0)
    return { emitIdx: entries[0].idx, record, droppedCount, droppedChars }
  }

  // 无 apiBlockIndex 但整组均为单块且含多个不同身份（如 thinking / text / 并行 tool_use）：
  // 识别为按块分片（Claude Code 原生写盘形态），按块身份折叠同块前缀并合并，不丢块。
  const idents = entries.map((e) => singleBlockIdentity(e.rec))
  const allSingle = idents.every((id) => id !== null)
  const distinct = new Set(idents.filter((id) => id !== ''))
  if (allSingle && distinct.size >= 2) {
    const buckets = []
    const toolBucketIdx = new Map()
    let prevIdent = null
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]
      const ident = idents[i]
      if (ident === '') {
        droppedCount += 1
        droppedChars += e.weight
        continue
      }
      if (ident.startsWith('tool_use:')) {
        if (toolBucketIdx.has(ident)) {
          buckets[toolBucketIdx.get(ident)].push(e)
        } else {
          toolBucketIdx.set(ident, buckets.length)
          buckets.push([e])
        }
      } else if (ident === prevIdent && buckets.length > 0) {
        buckets[buckets.length - 1].push(e)
      } else {
        buckets.push([e])
      }
      prevIdent = ident
    }
    const mergedContent = []
    for (const bucket of buckets) {
      const { best, dropped } = pickBest(bucket)
      drop(dropped)
      mergedContent.push(...toContentBlocks(best.rec.message?.content))
    }
    const record = mergeGroupRecord(entries, mergedContent, false)
    return { emitIdx: entries[0].idx, record, droppedCount, droppedChars }
  }

  // 形态 A：纯增量前缀快照 → 留权重最大的一条，其余计作折叠丢弃。
  const { best, dropped } = pickBest(entries)
  drop(dropped)
  return { emitIdx: best.idx, record: best.rec, droppedCount, droppedChars }
}

function collapseCherryStudio(raw) {
  const { recs, skipped, skippedLines, secrets } = parseJsonlLines(raw)
  const groups = new Map()
  let turnEpoch = 0
  for (let i = 0; i < recs.length; i += 1) {
    const rec = recs[i]
    if (isHumanTurnBoundary(rec)) {
      turnEpoch += 1
      continue
    }
    const baseKey = snapshotKey(rec)
    if (!baseKey) continue
    const groupKey = turnEpoch + '\0' + baseKey
    if (!groups.has(groupKey)) groups.set(groupKey, [])
    groups.get(groupKey).push({ idx: i, rec, weight: snapshotWeight(rec) })
  }

  const emitted = new Map() // idx -> 最终输出的记录对象
  let collapsedSnapshots = 0
  let collapsedChars = 0
  for (const entries of groups.values()) {
    const resolved = resolveGroup(entries)
    emitted.set(resolved.emitIdx, resolved.record)
    collapsedSnapshots += resolved.droppedCount
    collapsedChars += resolved.droppedChars
  }

  const lines = []
  for (let i = 0; i < recs.length; i += 1) {
    const rec = recs[i]
    if (!rec || typeof rec !== 'object') continue
    if (snapshotKey(rec)) {
      if (!emitted.has(i)) continue
      lines.push(JSON.stringify(emitted.get(i)))
    } else {
      lines.push(JSON.stringify(rec))
    }
  }
  return {
    jsonl: lines.join('\n') + (lines.length ? '\n' : ''),
    collapsedSnapshots,
    collapsedChars,
    skipped,
    skippedLines,
    secrets,
  }
}

/** 折叠流式快照（并合并 apiBlockIndex 分片），返回可交给 convertClaudeJsonl 的 JSONL 文本。 */
export function collapseCherryStudioSnapshots(raw) {
  return collapseCherryStudio(raw).jsonl
}

/** Cherry Studio 转录 → DSH 会话事件。 */
export function convertCherrystudioJsonl(raw, args = {}) {
  const collapsed = collapseCherryStudio(raw)
  const out = convertClaudeJsonl(collapsed.jsonl, args)
  // 还原原始输入的畸形行与疑似 secrets（折叠层重序列化后会把畸形行吞成 0、把行号偏掉）。
  if (collapsed.skipped > 0) {
    out.skipped = (out.skipped || 0) + collapsed.skipped
    out.skippedLines = collapsed.skippedLines
  }
  if (collapsed.secrets.length > 0) out.secrets = collapsed.secrets
  if (collapsed.collapsedSnapshots > 0) out.collapsedSnapshots = collapsed.collapsedSnapshots
  if (collapsed.collapsedChars > 0) out.collapsedChars = collapsed.collapsedChars
  return out
}
