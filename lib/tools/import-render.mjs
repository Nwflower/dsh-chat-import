// lib/tools/import-render.mjs — 导入结果的人类可读文案（import_chat 的 render 与 /import 命令共用）
//
// 文案按来源 spec 的 label 取批量单位（「文件」/「会话」/「线程」）与跳过原因，sourceLabel
// 进「非 X transcript」提示。只读结果字段，不拼入任何会话内容（畸形行只报行号与 kind）。
// 跳过原因要说全（storedShrunk / sourceShrunk / changedInPlace / argsChanged / budgetChanged /
// appendedSkipped / olderTurnsSkipped / backfilled，见 docs/architecture.md D13）：用户看到「已存在，跳过」时必须
// 知道为什么、要不要 force。

import { DEGRADED_COUNT_FIELDS } from '../import-batch.mjs'

// 裁剪上报摘要（trimmed 存在时追加一句人类可读说明）
function trimmedNote(v) {
  const t = v && v.trimmed
  // 预算被窗口钳过必须说出来：用户给的是自己填的数，静默改数比不改更糟
  const clamped = v && typeof v.budgetClampedFrom === 'number'
    ? '预算 ' + v.budgetClampedFrom + ' 超过模型窗口可用上限，已按窗口钳制' : ''
  const bits = []
  if (clamped) bits.push(clamped)
  const cropped = !!t && (t.droppedTurns > 0 || t.croppedBlocks > 0 || t.droppedOversized > 0 || t.summaryInserted)
  if (cropped) {
    if (t.droppedTurns > 0) bits.push('裁剪 ' + t.droppedTurns + ' 轮')
    if (t.croppedBlocks > 0) bits.push('裁剪 ' + t.croppedBlocks + ' 条超长内容')
    if (t.droppedOversized > 0) bits.push('丢弃 ' + t.droppedOversized + ' 条超半消息')
    if (t.summaryInserted) bits.push('已插入摘要')
    bits.push('估算 ' + t.estimatedTokens + '/' + t.budget + ' tokens，来源 ' + t.source)
  }
  return bits.length > 0 ? '（' + bits.join('，') + '）' : ''
}

// 降级计数的人类可读标签（与 lib/import-batch.mjs 的 DEGRADED_COUNT_FIELDS 同源）
const DETAIL_COUNT_LABELS = {
  metaMessages: 'isMeta 记录',
  toolUseResultsMerged: '富结果 sidecar',
  backendToolCalls: '后端工具调用',
  droppedToolResultBlocks: '无法映射的结果块',
  droppedMalformedOutputs: '未知输出块',
  droppedMalformedArgs: '畸形工具参数',
  missingToolInputs: '源未保存工具参数',
  missingToolOutputs: '源未保存工具结果',
  droppedInjected: '跳过的宿主注入记录',
  resetBoundaries: '源会话清空（/clear）',
  unknownEvents: '未知事件',
  droppedAttachments: '未导入附件',
  unannouncedToolCalls: '无声明补出的工具调用',
  orphanResults: '无调用的执行结果',
  collapsedSnapshots: '折叠流式快照',
  collapsedChars: '折叠快照字符',
  collapsedProjections: '折叠物化投影记录',
  collapsedProjectionChars: '折叠投影字符',
  olderUncachedSegments: '更早历史分段未缓存',
  missingTurnStarts: '缺轮次起始补空轮',
  nonCompletedTurns: '未正常收尾轮次',
  truncatedTurns: '截断未收尾轮次',
  unknownParts: '未知 part',
  unparsableParts: 'parts 解析失败的消息',
}

// 畸形行明细 + 保真 / 降级计数（失败要大声：这些计数原本只停在转换器返回值里）
function detailsNote(v) {
  const skippedLines = v.skippedLines || []
  const counts = []
  if (v.secrets && v.secrets.length > 0) counts.push('secrets 命中 ' + v.secrets.length + ' 处')
  if (v.permissionCount) counts.push('permission ' + v.permissionCount + ' 条')
  if (v.metaMessages) counts.push('isMeta 记录 ' + v.metaMessages + ' 条')
  if (v.images) counts.push('图片落成附件 ' + v.images + ' 张')
  if (v.imagesDegraded) counts.push('图片降级占位 ' + v.imagesDegraded + ' 张')
  if (v.toolUseResultsMerged) counts.push('富结果 sidecar ' + v.toolUseResultsMerged + ' 条')
  if (v.backendToolCalls) counts.push('后端工具调用 ' + v.backendToolCalls + ' 次')
  if (v.droppedToolResultBlocks) counts.push('无法映射的结果块 ' + v.droppedToolResultBlocks + ' 个')
  if (v.droppedMalformedOutputs) counts.push('未知输出块 ' + v.droppedMalformedOutputs + ' 个')
  if (v.droppedMalformedArgs) counts.push('畸形工具参数 ' + v.droppedMalformedArgs + ' 条')
  if (v.missingToolInputs) counts.push('源未保存工具参数 ' + v.missingToolInputs + ' 条')
  if (v.missingToolOutputs) counts.push('源未保存工具结果 ' + v.missingToolOutputs + ' 条')
  // Copilot CLI：上游事件格式无稳定承诺，认不出的事件与没配上的执行轨迹必须点名
  if (v.unknownEvents) counts.push('未知事件 ' + v.unknownEvents + ' 条')
  if (v.droppedAttachments) counts.push('未导入附件 ' + v.droppedAttachments + ' 个')
  if (v.unannouncedToolCalls) counts.push('无声明补出的工具调用 ' + v.unannouncedToolCalls + ' 次')
  if (v.orphanResults) counts.push('无调用的执行结果 ' + v.orphanResults + ' 条')
  if (v.collapsedSnapshots) counts.push('折叠流式快照 ' + v.collapsedSnapshots + ' 条' + (v.collapsedChars ? '（' + v.collapsedChars + ' 字符）' : ''))
  // AutoClaw：一条消息被源端物化成多条记录（reasoning / tool_call / answer 与 assistant 正文逐字
  // 重复），折叠不重发；报出折叠量才能核对「一条回复没被拆成多条」确实发生了。
  if (v.collapsedProjections) counts.push('折叠物化投影记录 ' + v.collapsedProjections + ' 条' + (v.collapsedProjectionChars ? '（' + v.collapsedProjectionChars + ' 字符）' : ''))
  if (v.olderUncachedSegments) counts.push('更早历史分段未缓存 ' + v.olderUncachedSegments + ' 段')
  if (v.missingTurnStarts) counts.push('缺轮次起始、补空轮承载 ' + v.missingTurnStarts + ' 处')
  if (v.nonCompletedTurns) counts.push('未正常收尾轮次 ' + v.nonCompletedTurns + ' 轮（标记为 aborted）')
  if (v.truncatedTurns) counts.push('截断未收尾轮次 ' + v.truncatedTurns + ' 轮（无 turn.finished，标记为 aborted）')
  if (v.missingToolOutputs) counts.push('源未保存工具结果 ' + v.missingToolOutputs + ' 条')
  if (v.unknownParts) counts.push('未知 part ' + v.unknownParts + ' 个')
  if (v.unparsableParts) counts.push('parts 解析失败的消息 ' + v.unparsableParts + ' 条')
  if (v.droppedInjected) counts.push('无轮可挂的注入消息 ' + v.droppedInjected + ' 条')
  // omp 的 /clear：源侧模型视角从清空点之后开始，清空点之前的内容未进日志（fullHistory 可保留）
  if (v.resetBoundaries) counts.push('源会话清空（/clear）' + v.resetBoundaries + ' 次，清空点之前的内容未进日志')
  // 展平信封还原（Codex Desktop 外部导入的 rollout）：还原数 + 两项降级
  if (v.externalAgent && v.externalAgent.calls) counts.push('还原外部工具调用 ' + v.externalAgent.calls + ' 次')
  if (v.externalAgent && v.externalAgent.orphanResults) counts.push('无调用的工具结果 ' + v.externalAgent.orphanResults + ' 条（保留为正文）')
  if (v.externalAgent && v.externalAgent.malformed) counts.push('畸形工具信封 ' + v.externalAgent.malformed + ' 个')
  // 归组：未归组的会话仍在，只是落在侧栏「未分组」——不报出来用户就只会觉得「没导入」
  if (v.workspaceCreated && v.workspace) counts.push('新建工作区 ' + v.workspace)
  if (v.ungrouped) counts.push('未归组 ' + v.ungrouped + ' 个会话（' + (v.ungroupedReason || '原因未知') + '）')
  if (skippedLines.length === 0) return counts.join('、')
  const lines = skippedLines.slice(0, 20).map((s) => 'L' + s.line).join('/')
  const more = skippedLines.length > 20 ? ' …' : ''
  return '畸形行明细：' + lines + more + (counts.length ? '（' + counts.join('、') + '）' : '')
}

// 「已存在，跳过」的原因：按判定优先级取第一个命中的标注
function alreadyImportedReason(v) {
  if (v.storedShrunk) return 'DSH 侧会话日志比上次落盘时短（storedShrunk，被外部截短），不写、跳过；需要完整副本请用 force:true'
  if (v.sourceShrunk) return '源文件轮次减少（sourceShrunk），跳过；需要完整副本请用 force:true'
  if (v.changedInPlace) return '源文件在既有轮次内变化（append-only 无法改写），跳过'
  if (v.argsChanged) return '导入参数已变化（args-changed），跳过；需要按新参数导入请用 force:true'
  if (v.budgetChanged) return '上下文预算已变化（budget-changed），跳过；需要按新预算导入请用 force:true'
  if (v.appendedSkipped) return '源文件已增长但读不到 DSH 侧日志长度，跳过增量续写'
  if (v.olderTurnsSkipped) return '源里补回了更早的 ' + v.olderTurnsSkipped + ' 轮，无法插进已有会话（olderTurnsSkipped），跳过；需要完整副本请用 force:true'
  if (v.backfilled) return '已回填导入记录（旧版本导入的会话）'
  return '源文件未变化'
}

// 忽略墓碑的原因码 → 人话（语义与 lib/ignore.mjs 头部的 reason 表一一对应）
function ignoreReasonText(code) {
  if (code === 'archived') return '会话在 DSH 里被归档'
  if (code === 'retracted') return '该次导入已被撤回（retract / purge）'
  if (code === 'workspace-deleted') return '所属工作区已被删除'
  if (code === 'hidden') return '已在侧栏面板隐藏'
  return code ? '忽略记录（' + code + '）' : '忽略记录'
}

// 结果条目里的忽略原因码：单文件在 reason（面板摘要）或 skipReason（'ignored:<code>'），
// 批量条目在 reason。取不到时返回空串（只报「被忽略」，不虚构原因）。
function ignoredReasonOf(r) {
  if (!r || typeof r !== 'object') return ''
  if (typeof r.reason === 'string' && r.reason) return r.reason
  const s = r.skipReason
  if (typeof s === 'string' && s.startsWith('ignored:')) return s.slice('ignored:'.length)
  return ''
}

// 被忽略墓碑挡下时的一致收尾：原因 + 两条出路（永久解除 / 一次性越权），不静默计数。
const IGNORE_WAY_OUT = '解除忽略：/import-ignore remove <sessionId|sourcePath>（永久）；或 force:true 越权导入一次'

/**
 * 导入结果 → 一段人类可读文本。
 * @param value - runImportSpec / importFileTarget 的结果（单文件 / 批量 / 预览）
 * @param spec - 来源 spec（取 label / sourceLabel；缺省按「文件」与 transcript 措辞）
 */
export function renderImportText(value, spec) {
  const label = (spec && spec.label) || {}
  const sourceLabel = (spec && spec.sourceLabel) || 'transcript'
  const batchUnit = label.batch || '文件'
  // dry-run 预览：人类可读清单（未落盘提示 + 逐条明细摘要）
  if (value.preview === true) {
    if (value.mode === 'batch') {
      const detail = (value.results || []).slice(0, 5).map((r) => '  - ' + r.path
        + (r.title ? '：' + r.title : '')
        + (r.skipReason ? '：' + r.skipReason : '')
        + (detailsNote(r) ? '（' + detailsNote(r) + '）' : '')
        + (r.status === 'failed' && r.error ? '：' + r.error : ''))
      return '预览（dry-run，未落盘）：共 ' + value.total + ' 个' + batchUnit
        + (detail.length ? '\n' + detail.join('\n') : '')
    }
    return '预览（dry-run，未落盘）：'
      + (value.title ? '《' + value.title + '》' : '')
      + (value.turns > 0 ? value.turns + ' 轮对话' : '无可导入内容')
      + '（' + value.messages + ' 条消息、' + value.toolCalls + ' 次工具调用'
      + (value.skipped ? '、跳过 ' + value.skipped : '') + '）'
      + (value.skipReason ? '\n跳过原因：' + value.skipReason : '')
      + (detailsNote(value) ? '\n' + detailsNote(value) : '')
  }
  if (value.mode === 'batch') {
    const bits = ['共扫描 ' + value.total + ' 个' + batchUnit]
    if (value.imported) bits.push('新增 ' + value.imported + ' 个会话')
    if (value.reimported) bits.push('其中 ' + value.reimported + ' 个是重导新副本（原会话保留）')
    if (value.appended) bits.push('续写 ' + value.appended + ' 个会话')
    if (value.alreadyImported) bits.push('已存在 ' + value.alreadyImported + ' 个')
    if (value.skipped) bits.push('跳过 ' + value.skipped + ' 个（' + (label.skipped || '非 ' + sourceLabel + ' transcript') + '）')
    // 忽略墓碑单独报：一条都没导入时，「跳过」里混着它最容易被当成已处理
    const ignoredEntries = (value.results || []).filter((r) => r.status === 'ignored')
    const ignoredCodes = [...new Set(ignoredEntries.map(ignoredReasonOf).filter(Boolean))]
    if (value.ignored) {
      bits.push('忽略 ' + value.ignored + ' 个（' + (ignoredCodes.length ? ignoredCodes.map(ignoreReasonText).join('，') : '忽略表命中') + '）')
    }
    if (value.failed) bits.push('失败 ' + value.failed + ' 个')
    if (value.images) bits.push('图片落成附件 ' + value.images + ' 张')
    if (value.imagesDegraded) bits.push('图片降级占位 ' + value.imagesDegraded + ' 张')
    // 批量结果的降级计数：把每条结果里的计数按字段求和后展示（否则一库多会话来源
    // 的折叠/注入/附件计数只在各自的 results[i] 里，批量摘要一句都不提）
    const nested = (value.results || []).filter((r) => r && typeof r === 'object')
    for (const key of DEGRADED_COUNT_FIELDS) {
      const sum = nested.reduce((n, r) => n + (typeof r[key] === 'number' ? r[key] : 0), 0)
      if (sum > 0) bits.push(DETAIL_COUNT_LABELS[key] + ' ' + sum)
    }
    const trimmedItems = (value.results || []).filter((r) => r.trimmed).length
    if (trimmedItems) bits.push(trimmedItems + ' 个会话触发预算裁剪')
    // 失败 / 跳过 / 忽略原因要可见，不只计数（最多展示 5 条）
    const problems = (value.results || []).filter((r) => r.status === 'failed' || r.status === 'skipped' || r.status === 'ignored').slice(0, 5)
    const detail = problems.map((r) => '  - ' + r.path + (r.error ? '：' + r.error
      : r.status === 'ignored' ? '：被忽略墓碑挡下（' + ignoreReasonText(ignoredReasonOf(r)) + '）'
        : r.reason ? '：' + r.reason : ''))
    const wayOut = ignoredEntries.length > 0 || value.ignored ? '\n' + IGNORE_WAY_OUT : ''
    return '批量导入完成：' + bits.join('，') + (detail.length ? '\n' + detail.join('\n') : '') + wayOut
  }
  // 忽略墓碑挡下：说清被什么挡住、怎么放行——只报「跳过」时用户会以为已经处理过
  if (value.status === 'ignored') {
    return '未导入：该源有忽略记录（' + ignoreReasonText(ignoredReasonOf(value)) + '）。' + IGNORE_WAY_OUT + '。'
  }
  if (value.status === 'skipped' && value.sessionId === 'none') {
    const details = detailsNote(value)
    return '跳过导入：' + (value.skipReason || '非 ' + sourceLabel + ' transcript') + (details ? '\n' + details : '')
  }
  if (value.status === 'appended') {
    return '会话 ' + value.sessionId + ' 已续写 ' + value.appendedTurns + ' 轮、' + value.appendedEvents + ' 条事件（源文件新增轮次）。' + trimmedNote(value)
  }
  if (value.status === 'imported' && value.reimported) {
    // 重导另铸副本的三种情形说清楚：被续聊（最需要解释）、无基线（旧记录）、显式 force
    const why = value.reimported.reason === 'continued-in-dsh'
      ? '该会话已在 DSH 续聊过，继续往里追加导入轮次会混进你自己的对话，'
      : value.reimported.reason === 'baseline-missing'
        ? '旧记录没有基线（无法判断是否被续聊），'
        : ''
    return '已重导为新会话 ' + value.reimported.current + '：' + why
      + '原会话 ' + value.reimported.previous + ' 原样保留，两者都能继续。' + trimmedNote(value)
  }
  if (value.alreadyImported) {
    return '会话 ' + value.sessionId + ' 已存在，跳过导入：' + alreadyImportedReason(value) + '。'
  }
  const details = detailsNote(value)
  return '已导入 ' + value.turns + ' 轮对话（' + value.messages + ' 条消息、' + value.toolCalls + ' 次工具调用）→ 会话 ' + value.sessionId
    + (value.skipped ? '（跳过 ' + value.skipped + ' 行畸形记录）' : '') + trimmedNote(value) + (details ? '\n' + details : '')
}

/** import_chat 的 output.render：同一段文案包成文本块。 */
export function renderImportResult(_args, value, spec) {
  return [{ type: 'text', text: renderImportText(value, spec) }]
}
