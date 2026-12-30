// lib/import-batch.mjs — 批量导入的共用件：目录收集、批量计数口径、结果条目归一
//
// 目录批量（标准来源 / grokbuild / kimi / vibe / codex / bundle）、多会话源（一库多会话
// 的 decideMulti）与嵌套批（面板多选、Trae 多库）都按同一口径计数：
//   imported        新落一份会话（含 replace 覆盖重导——同样是完整写入一份）
//   appended        既有会话续写尾部
//   alreadyImported 源未变 / 内容未变 / 只能跳过的已导入状态
//   skipped         无可导入内容
//   ignored         被忽略墓碑挡下（撤回 / 归档 / 删除的工作区，见 lib/ignore.mjs）
//   failed          单项抛错（不中断整批）
//   reimported      其中「重导另铸副本」的条数（已含在 imported 里）
// 图片与未归组汇总（images / imagesDegraded / ungrouped）>0 才占键。计数口径各写一份时
// 已经漂移过（有的批量把 replaced 记成 skipped），所以收在这里。
// 无依赖：只消费调用方传入的 ctx.fs 与结果对象。

// ── 目录收集 ──────────────────────────────────────────────────────────────

/**
 * 递归收集目录下满足 accept(entry) 的文件 target，追加进 out 并返回 out。顺序依赖
 * ctx.fs.listDir 的名称排序契约（mock host 按名排序，真实 fs 服务同契），不做二次排序。
 * recursive 为 false 时只看本层。
 */
export async function collectFiles(ctx, dirTarget, out, recursive, accept) {
  for (const entry of await ctx.fs.listDir(dirTarget)) {
    if (entry.type === 'directory') {
      if (recursive) await collectFiles(ctx, entry.target, out, recursive, accept)
    } else if (entry.type === 'file' && accept(entry)) {
      out.push(entry.target)
    }
  }
  return out
}

// 会话主 transcript 的伴生 JSONL（事件日志 / 冲突日志 / 守护文件 / 索引）不是会话本身，
// 目录批量扫描时排除（Reasonix V2 的 <id>.events.jsonl 是 WAL，非主 transcript；
// CodeArts Desktop 的 messages.index.jsonl 是 history.jsonl 的字节区间索引）。
// .zstd 压缩变体同口径（与 file-import 的 isImportableName 一致，修复前只挡 .jsonl 裸后缀）。
export function isSidecarJsonl(name) {
  return /\.(events|conflicts|guardian|index)\.jsonl(\.zstd)?$/i.test(name)
}

// 会话 transcript 的伴生 JSON 元数据不是会话本身：CodeBuddy Code 的
// <sessionId>.meta.json 是 <sessionId>.jsonl 的标题 / cwd 侧车，收下会让同一会话被导入两次。
export function isSidecarJson(name) {
  return /\.meta\.json$/i.test(name)
}

/** 递归收集 .jsonl（排除伴生 JSONL）。第 5 个参数（collector 协议里的 args）不消费。 */
export function collectJsonlFiles(ctx, dirTarget, out, recursive) {
  return collectFiles(ctx, dirTarget, out, recursive, (e) => /\.jsonl$/i.test(e.name) && !isSidecarJsonl(e.name))
}

/** 递归收集 .json（ChatGPT 导出 / Gemini 会话）。伴生元数据侧车排除。 */
export function collectJsonFiles(ctx, dirTarget, out, recursive) {
  return collectFiles(ctx, dirTarget, out, recursive, (e) => /\.json$/i.test(e.name) && !isSidecarJson(e.name))
}

/**
 * 递归收集「会话目录」（一个会话 = 一个目录的来源：grokbuild / kimi / vibe）：子目录满足
 * isSessionDir(sub) 即收下且不再下钻（会话目录里的子代理等不并入），否则 recursive 时下钻。
 */
export async function collectSessionDirs(ctx, dirTarget, out, recursive, isSessionDir) {
  for (const entry of await ctx.fs.listDir(dirTarget)) {
    if (entry.type !== 'directory') continue
    const sub = await ctx.fs.resolve(entry.target.displayPath || entry.target.targetKey)
    if (await isSessionDir(sub)) out.push(sub)
    else if (recursive) await collectSessionDirs(ctx, sub, out, recursive, isSessionDir)
  }
  return out
}

// ── 批量计数 ──────────────────────────────────────────────────────────────

/** 空计数器（键集即批量结果的计数口径）。 */
export function createBatchTally() {
  return { imported: 0, alreadyImported: 0, appended: 0, reimported: 0, skipped: 0, ignored: 0, failed: 0, images: 0, imagesDegraded: 0, ungrouped: 0 }
}

/** 单项结果（单会话导入结果 / decideMulti 的逐会话决策）按 status 计入。 */
export function tallyItem(tally, item) {
  const status = item && item.status
  if (status === 'imported' || status === 'replaced') tally.imported++
  else if (status === 'appended') tally.appended++
  else if (status === 'already-imported') tally.alreadyImported++
  else if (status === 'ignored') tally.ignored++
  else if (status === 'failed') tally.failed++
  else tally.skipped++
  if (item && item.reimported) tally.reimported++
  if (item && typeof item.images === 'number') tally.images += item.images
  if (item && typeof item.imagesDegraded === 'number') tally.imagesDegraded += item.imagesDegraded
  if (item && typeof item.ungrouped === 'number') tally.ungrouped += item.ungrouped
  else if (item && item.ungrouped) tally.ungrouped += 1
  return tally
}

/** 嵌套批量结果（多会话源的单库结果 / 子批）逐键累加。 */
export function tallyBatch(tally, batch) {
  for (const key of Object.keys(tally)) {
    if (batch && typeof batch[key] === 'number') tally[key] += batch[key]
  }
  return tally
}

/** 批量结果骨架：total + 计数 + 汇总（图片 / 未归组 >0 才占键）+ results。 */
export function batchSummary(tally, total, results) {
  return {
    total,
    imported: tally.imported,
    alreadyImported: tally.alreadyImported,
    appended: tally.appended,
    reimported: tally.reimported,
    skipped: tally.skipped,
    ignored: tally.ignored,
    failed: tally.failed,
    ...(tally.images > 0 ? { images: tally.images } : {}),
    ...(tally.imagesDegraded > 0 ? { imagesDegraded: tally.imagesDegraded } : {}),
    ...(tally.ungrouped > 0 ? { ungrouped: tally.ungrouped } : {}),
    results,
  }
}

// ── 结果条目 ──────────────────────────────────────────────────────────────

// 转换层降级计数的**纯数值**字段（单一清单，D21）：单文件路径由 import-core 的
// attachConversionDetails 合并进公开结果，一库多会话路径（decideMulti → decideItem）从这里
// 逐条透进批量条目；预览漏斗（previewEntry）与工具输出 schema（IMPORT_REPORT_PROPS /
// previewEntryProps）也从这里同源派生，才不会「单文件报了、批量条目/预览/渲染静默丢」。
// >0 才占键。
// imagesDegraded / images 不在表内：它们在宿主层（附件落地失败 / storeImages 关）与转换层
// （拿不到字节）两边计数、单文件路径由 attachConversionDetails 做加法合并，口径与纯透传不同。
// 语义分工：
//   metaMessages / toolUseResultsMerged = Claude 的 isMeta 与富结果 sidecar；
//   backendToolCalls = Grok Build 的后端工具调用数（只计数不映射）；
//   droppedToolResultBlocks / droppedMalformedOutputs / droppedMalformedArgs /
//   missingToolInputs / missingToolOutputs = 结果块与参数的降级数；
//   droppedInjected / resetBoundaries = 无轮可挂的注入消息与 /clear；
//   unknownEvents / droppedAttachments / unannouncedToolCalls / orphanResults =
//   Copilot CLI / AutoClaw 事件流的未知事件、未导入附件、无声明调用、无调用结果；
//   collapsedSnapshots / collapsedChars = 同一条回复的流式前缀快照（Cherry Studio）；
//   collapsedProjections / collapsedProjectionChars = 一条消息被源端物化成多条独立记录
//  （reasoning / tool_call / answer 投影，AutoClaw neutral-session）；
//   olderUncachedSegments = Today 更早的历史分段未本地缓存；
//   missingTurnStarts / nonCompletedTurns / truncatedTurns = OfficeAce 缺 turn.started、
//   显式未正常收尾（status≠completed）、隐式 EOF 截断（无 turn.finished）；
//   missingToolOutputs = OfficeAce 声明了 tool_call 但始终未收到 tool_result（宿主补空结果前上报）；
//   unknownParts / unparsableParts = Qwen 二代 UIMessage 的未知 part 与解析失败消息。
export const DEGRADED_COUNT_FIELDS = Object.freeze([
  'metaMessages', 'toolUseResultsMerged', 'backendToolCalls', 'droppedToolResultBlocks',
  'droppedMalformedOutputs', 'droppedMalformedArgs', 'missingToolInputs', 'missingToolOutputs',
  'droppedInjected', 'resetBoundaries', 'unknownEvents', 'droppedAttachments',
  'unannouncedToolCalls', 'orphanResults',
  'collapsedSnapshots', 'collapsedChars', 'collapsedProjections', 'collapsedProjectionChars',
  'olderUncachedSegments', 'missingTurnStarts', 'nonCompletedTurns', 'truncatedTurns',
  'missingToolOutputs', 'unknownParts', 'unparsableParts',
])

/** 把转换输出里 >0 的降级计数摊平成公开结果字段（两处漏斗共用）。 */
export function degradedCounters(converted) {
  const out = {}
  for (const key of DEGRADED_COUNT_FIELDS) {
    if (typeof converted[key] === 'number' && converted[key] > 0) out[key] = converted[key]
  }
  return out
}

// 单文件结果透到批量条目的可选字段（skipReason 改名 reason，其余原样）。降级计数由
// DEGRADED_COUNT_FIELDS 展开（不再手抄一份，抄漏即在批量里静默丢字段）；其余字段是决策层
// 报告与结构件。与 tools/schema.mjs 的批量条目 properties 对账由 test/tool-surface.test.mjs 守着。
export const BATCH_ITEM_FIELDS = [
  'skipReason', 'error', 'appendedTurns', 'appendedEvents', 'appendedSkipped', 'olderTurnsSkipped', 'sourceShrunk', 'storedShrunk',
  'changedInPlace', 'argsChanged', 'budgetChanged', 'backfilled', 'droppedBoundaryResults', 'orphanToolResults',
  'duplicateToolResults', 'images', 'imagesDegraded', 'externalAgent', 'reimported',
  'staleGhost', 'trimmed', 'skippedLines', 'secrets', 'permissionCount', 'walMerged', 'walRecords', 'compacted',
  'compactions', 'compactionSummaryMissing', 'workspace', 'workspaceMode', 'workspaceCreated',
  'ungrouped', 'ungroupedReason', 'validation', 'staleRegistry',
  ...DEGRADED_COUNT_FIELDS,
]

/** 把单文件结果归一为批量 results 条目（skipReason → reason；可选字段原样带过）。 */
export function batchItem(path, single) {
  const item = {
    path,
    status: single.status,
    sessionId: single.sessionId,
    turns: single.turns,
    messages: single.messages,
    toolCalls: single.toolCalls,
    skipped: single.skipped,
  }
  for (const k of BATCH_ITEM_FIELDS) {
    if (single[k] !== undefined) item[k === 'skipReason' ? 'reason' : k] = single[k]
  }
  return item
}

/** 单项失败条目（失败要大声：错误原文进结果，不中断整批）。 */
export function failedItem(path, err) {
  return { path, status: 'failed', error: String((err && err.message) || err) }
}
