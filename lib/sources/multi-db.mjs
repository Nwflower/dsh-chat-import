// lib/sources/multi-db.mjs — 一个目录下有多个会话库（多账户 / 多 profile）时的逐库导入与预览
//
// 单个库读失败只记入 failed 并跳过，不拖垮其余库；registry 写入合并为批末一次提交。
// 库的定位由各来源负责，这里只接收已定位的 target 列表。

import { beginRegistryBatch, endRegistryBatch, listPersistedIds } from '../imports.mjs'
import { createBatchTally, tallyBatch, batchSummary, failedItem } from '../import-batch.mjs'

const pathOf = (ctx, target) => target.displayPath || ctx.fs.processPath(target)

/** 逐库 importOne(target, options) 并汇总成一份批量结果。 */
export async function importDatabases(ctx, targets, importOne, options = {}) {
  const persisted = options.persisted ?? await listPersistedIds(ctx)
  const results = []
  const tally = createBatchTally()
  let total = 0
  beginRegistryBatch(options.registryDir)
  try {
    for (const target of targets) {
      try {
        const result = await importOne(target, { ...options, persisted })
        total += typeof result.total === 'number' ? result.total : 0
        tallyBatch(tally, result)
        results.push(...(result.results || []))
      } catch (error) {
        tally.failed++
        results.push(failedItem(pathOf(ctx, target), error))
      }
    }
  } finally {
    await endRegistryBatch()
  }
  return batchSummary(tally, total, results)
}

/** 逐库 previewOne(target) 并汇总（零副作用）。 */
export async function previewDatabases(ctx, targets, previewOne) {
  const results = []
  let total = 0
  for (const target of targets) {
    try {
      const preview = await previewOne(target)
      total += preview.total
      results.push(...preview.results)
    } catch (error) {
      results.push(failedItem(pathOf(ctx, target), error))
    }
  }
  return { total, results }
}
