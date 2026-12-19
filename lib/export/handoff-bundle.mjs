// lib/export/handoff-bundle.mjs — 通用任务交接包（Markdown + Interchange v1 JSON）序列化器
//
// 纯函数，零 DSH/FS 依赖。服务于 AGY（Antigravity）及任意需要通过上下文注入 / 交接文档
// 续聊的智能体：不伪造目标闭源数据库（如 AGY conversations/*.db protobuf），而是将标准
// Interchange v1 IR 或 DSH 事件流渲染为结构化、有界、可校验的交接 Markdown 与便携 JSON。

import { dshEventsToIR } from '../convert/dsh-to-ir.mjs'
import { INTERCHANGE_MARKER } from '../convert/generic.mjs'
import { sanitizeParseError } from '../convert/core.mjs'
import { summarizeDegradations } from '../convert/interchange.mjs'

const PATH_KEYS = ['path', 'file_path', 'file', 'Path', 'TargetFile', 'AbsolutePath', 'cwd', 'directory']

function isInterchangeDoc(input) {
  return Boolean(
    input && typeof input === 'object'
    && (input.interchange === INTERCHANGE_MARKER || Array.isArray(input.turns)),
  )
}

function toInterchangeDoc(input) {
  if (!input || typeof input !== 'object') throw new Error('无效的会话输入')
  if (isInterchangeDoc(input) && !Array.isArray(input.events)) {
    const rawMeta = input.meta && typeof input.meta === 'object' ? input.meta : {}
    return {
      interchange: INTERCHANGE_MARKER,
      version: 1,
      meta: {
        id: typeof rawMeta.id === 'string' && rawMeta.id ? rawMeta.id : 'session',
        createdAt: Number.isFinite(rawMeta.createdAt) ? rawMeta.createdAt : Date.now(),
        ...(typeof rawMeta.cwd === 'string' && rawMeta.cwd ? { cwd: rawMeta.cwd } : {}),
        ...(typeof rawMeta.sourceId === 'string' && rawMeta.sourceId ? { sourceId: rawMeta.sourceId } : {}),
      },
      ...(typeof input.title === 'string' && input.title.trim() ? { title: input.title.trim() } : {}),
      provider: typeof input.provider === 'string' && input.provider ? input.provider : 'unknown',
      ...(typeof input.model === 'string' && input.model ? { model: input.model } : {}),
      turns: Array.isArray(input.turns) ? input.turns : [],
    }
  }
  if (Array.isArray(input.events)) {
    const converted = dshEventsToIR({
      meta: input.meta,
      events: input.events,
      title: input.title,
      provider: input.provider,
      model: input.model,
    })
    return {
      interchange: converted.interchange,
      version: converted.version,
      meta: converted.meta,
      ...(converted.title ? { title: converted.title } : {}),
      provider: converted.provider,
      ...(converted.model ? { model: converted.model } : {}),
      turns: converted.turns,
      _stats: converted.stats,
    }
  }
  throw new Error('输入必须包含 turns（Interchange IR）或 events（DSH 会话日志）')
}

function addTouchedPath(seen, list, val) {
  if (typeof val !== 'string') return
  const s = val.trim()
  if (!s || s.startsWith('{{') || s.length > 260) return
  if (seen.has(s)) return
  seen.add(s)
  list.push(s)
}

function collectTouchedFiles(turns) {
  const seen = new Set()
  const files = []
  for (const turn of turns) {
    for (const step of Array.isArray(turn.steps) ? turn.steps : []) {
      for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
        let parsed
        try {
          parsed = typeof tc.arguments === 'string' ? JSON.parse(tc.arguments) : tc.arguments
        } catch {
          parsed = null
        }
        if (!parsed || typeof parsed !== 'object') continue
        for (const key of PATH_KEYS) {
          addTouchedPath(seen, files, parsed[key])
        }
      }
    }
  }
  return files
}

function clipText(text, maxChars) {
  const s = String(text ?? '')
  if (!Number.isFinite(maxChars) || maxChars <= 0 || s.length <= maxChars) {
    return { text: s, truncated: false }
  }
  return {
    text: s.slice(0, maxChars) + '\n... (truncated ' + (s.length - maxChars) + ' chars)',
    truncated: true,
  }
}

function renderBlocks(blocks, { stats }) {
  if (!Array.isArray(blocks) || blocks.length === 0) return ''
  const parts = []
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
      parts.push(b.text.trim())
    } else if (b.type === 'image') {
      stats.attachmentSkipped += 1
      const label = b.name || (b.attachment && b.attachment.name) || 'image'
      parts.push(`[image: ${label}]`)
    }
  }
  return parts.join('\n')
}

function formatIso(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown'
  return new Date(ms).toISOString()
}

/**
 * 将 Interchange IR 或 DSH 会话序列化为交接 Markdown + Interchange v1 JSON。
 */
export function serializeHandoffBundle(input, opts = {}) {
  const targetAgent = typeof opts.targetAgent === 'string' && opts.targetAgent ? opts.targetAgent : 'antigravity'
  const includeToolOutputs = opts.includeToolOutputs !== false
  const maxToolOutputChars = Number.isFinite(opts.maxToolOutputChars) && opts.maxToolOutputChars > 0
    ? opts.maxToolOutputChars
    : 4000
  const maxTurns = Number.isFinite(opts.maxTurns) && opts.maxTurns > 0 ? Math.trunc(opts.maxTurns) : null

  const normalized = toInterchangeDoc(input)
  const { _stats, ...interchange } = normalized
  if (!Array.isArray(interchange.turns) || interchange.turns.length === 0) {
    throw new Error('无可导出的对话轮次')
  }

  const allTurns = interchange.turns
  const omittedTurns = maxTurns !== null && allTurns.length > maxTurns ? allTurns.length - maxTurns : 0
  const selectedTurns = omittedTurns > 0 ? allTurns.slice(-maxTurns) : allTurns

  const degCounts = {
    injectionSkipped: _stats ? _stats.skippedInjections : 0,
    orphanToolResult: _stats ? _stats.droppedToolResults : 0,
    attachmentSkipped: 0,
  }
  let truncatedToolOutputs = 0
  let totalSteps = 0
  let totalToolCalls = 0
  let totalToolResults = 0
  let lastUserPrompt = ''
  let lastAssistantReply = ''

  const touchedFiles = collectTouchedFiles(allTurns)
  const lines = []
  const sourceAgent = interchange.provider || 'unknown'
  const sourceSessionId = interchange.meta.sourceId || interchange.meta.id

  lines.push(`# Task Session Handoff (${sourceAgent} → ${targetAgent})`)
  lines.push('')
  lines.push('| Field | Value |')
  lines.push('| --- | --- |')
  if (interchange.title) lines.push(`| Title | ${interchange.title.replace(/\|/g, '\\|')} |`)
  lines.push(`| Source Agent | \`${sourceAgent}\` |`)
  lines.push(`| Source Session ID | \`${sourceSessionId}\` |`)
  if (interchange.meta.cwd) lines.push(`| Workspace (cwd) | \`${interchange.meta.cwd}\` |`)
  if (interchange.model) lines.push(`| Source Model | \`${interchange.model}\` |`)
  lines.push(`| Created At | ${formatIso(interchange.meta.createdAt)} |`)
  lines.push(`| Turns Included | ${selectedTurns.length} / ${allTurns.length} |`)
  lines.push('')

  lines.push('## Continuation Rules')
  lines.push('')
  lines.push(`- This session was migrated from \`${sourceAgent}\` to \`${targetAgent}\`.`)
  lines.push('- Tool names, paths, and permissions are governed by the current runtime environment.')
  lines.push('- Treat historical tool outputs below as stale evidence; re-verify files or commands before mutating state.')
  lines.push('')

  if (touchedFiles.length > 0) {
    lines.push('## Touched Files & Paths')
    lines.push('')
    for (const f of touchedFiles.slice(0, 40)) lines.push(`- \`${f}\``)
    if (touchedFiles.length > 40) lines.push(`- ... (${touchedFiles.length - 40} more)`)
    lines.push('')
  }

  if (omittedTurns > 0) {
    lines.push(`> Note: ${omittedTurns} earlier turn(s) omitted by maxTurns=${maxTurns}; full transcript is preserved in the accompanying Interchange JSON.`)
    lines.push('')
  }

  lines.push('## Conversation Turns')
  lines.push('')

  for (let i = 0; i < selectedTurns.length; i++) {
    const turn = selectedTurns[i]
    const turnNo = omittedTurns + i + 1
    const shadowTag = turn.shadowed ? ' (shadowed before compaction)' : ''
    lines.push(`### Turn ${turnNo}${shadowTag}`)
    lines.push('')

    if (turn.compaction && typeof turn.compaction.summary === 'string' && turn.compaction.summary.trim()) {
      lines.push('> **Source Compaction Summary**')
      lines.push('>')
      for (const line of turn.compaction.summary.trim().split(/\r?\n/)) {
        lines.push(`> ${line}`)
      }
      lines.push('')
    }

    const promptText = Array.isArray(turn.promptBlocks) && turn.promptBlocks.length > 0
      ? renderBlocks(turn.promptBlocks, { stats: degCounts })
      : String(turn.prompt ?? '').trim()
    if (promptText) {
      lastUserPrompt = promptText
      lines.push('**User:**')
      lines.push('')
      lines.push(promptText)
      lines.push('')
    }

    const steps = Array.isArray(turn.steps) ? turn.steps : []
    for (const step of steps) {
      totalSteps += 1
      const resultById = new Map()
      for (const tr of Array.isArray(step.toolResults) ? step.toolResults : []) {
        if (tr && tr.toolCallId) resultById.set(tr.toolCallId, tr)
      }

      const textParts = []
      const reasonings = []
      for (const b of Array.isArray(step.content) ? step.content : []) {
        if (!b || typeof b !== 'object') continue
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) textParts.push(b.text.trim())
        else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim()) reasonings.push(b.text.trim())
        else if (b.type === 'image') {
          degCounts.attachmentSkipped += 1
          textParts.push('[image]')
        }
      }

      if (reasonings.length > 0) {
        lines.push('<details><summary>Reasoning</summary>')
        lines.push('')
        lines.push(reasonings.join('\n\n'))
        lines.push('')
        lines.push('</details>')
        lines.push('')
      }

      if (textParts.length > 0) {
        const reply = textParts.join('\n\n')
        lastAssistantReply = reply
        lines.push('**Assistant:**')
        lines.push('')
        lines.push(reply)
        lines.push('')
      }

      for (const tc of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
        totalToolCalls += 1
        lines.push(`- Tool Call \`${tc.name}\` (\`${tc.id}\`): \`${tc.arguments || '{}'}\``)
        const tr = resultById.get(tc.id)
        if (tr) {
          totalToolResults += 1
          if (includeToolOutputs) {
            const rawOut = renderBlocks(tr.content, { stats: degCounts })
            if (rawOut) {
              const clipped = clipText(rawOut, maxToolOutputChars)
              if (clipped.truncated) truncatedToolOutputs += 1
              lines.push('')
              lines.push(`  Tool Result${tr.isError ? ' (error)' : ''}:`)
              lines.push('  ```text')
              for (const ol of clipped.text.split(/\r?\n/)) lines.push('  ' + ol)
              lines.push('  ```')
            }
          }
        }
      }
      if (Array.isArray(step.toolCalls) && step.toolCalls.length > 0) lines.push('')
    }

    if (turn.aborted) {
      lines.push('*[Turn aborted]*')
      lines.push('')
    }
  }

  const degradations = summarizeDegradations(degCounts)
  if (targetAgent === 'antigravity') {
    degradations.push({
      id: 'native-db-unsupported',
      kind: 'nativeDbUnsupported',
      strategy: 'text-fallback',
      count: 1,
    })
  }
  if (omittedTurns > 0) {
    degradations.push({
      id: 'turns-truncated',
      kind: 'turnsTruncated',
      strategy: 'skip-placeholder',
      count: omittedTurns,
    })
  }
  if (truncatedToolOutputs > 0) {
    degradations.push({
      id: 'tool-output-truncated',
      kind: 'toolOutputTruncated',
      strategy: 'text-fallback',
      count: truncatedToolOutputs,
    })
  }

  if (degradations.length > 0) {
    lines.push('## Degradations & Notes')
    lines.push('')
    for (const d of degradations) {
      lines.push(`- \`${d.id}\` (${d.strategy}): ${d.count}`)
    }
    lines.push('')
  }

  const markdown = lines.join('\n').replace(/\n+$/, '') + '\n'
  const interchangeJson = JSON.stringify(interchange, null, 2) + '\n'

  return {
    markdown,
    interchange,
    interchangeJson,
    degradations,
    summary: {
      title: interchange.title || '',
      sourceAgent,
      sourceSessionId,
      cwd: interchange.meta.cwd || null,
      model: interchange.model || null,
      turns: selectedTurns.length,
      totalTurns: allTurns.length,
      steps: totalSteps,
      toolCalls: totalToolCalls,
      toolResults: totalToolResults,
      touchedFiles,
      lastUserPrompt,
      lastAssistantReply,
    },
  }
}

/**
 * 校验交接 Markdown 与 Interchange v1 JSON 是否完整一致。
 */
export function verifyHandoffBundle(markdown, interchangeText) {
  const errors = []
  if (typeof markdown !== 'string' || !markdown.includes('# Task Session Handoff')) {
    errors.push('handoff markdown 缺少标题头')
  }
  let doc
  try {
    doc = JSON.parse(String(interchangeText || ''))
  } catch (err) {
    errors.push('interchange JSON 解析失败: ' + sanitizeParseError(err))
    return { ok: false, errors }
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    errors.push('interchange 顶层不是对象')
  } else {
    if (doc.interchange !== INTERCHANGE_MARKER) errors.push('缺少 interchange 内容标记')
    if (doc.version !== 1) errors.push('不支持的 interchange 版本')
    if (!Array.isArray(doc.turns) || doc.turns.length === 0) errors.push('turns 必须是非空数组')
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, turns: doc.turns.length }
}
