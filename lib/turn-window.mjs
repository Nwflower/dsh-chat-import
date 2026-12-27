// lib/turn-window.mjs — 「源只保留最近一段」的来源如何判断哪些轮是新的（纯函数）
//
// 豆包这类桌面端只在本地缓存每段对话的一个窗口：旧轮会被淘汰，往上翻又会补回更早的轮。
// 这时轮数不能当增量基线（窗口 1,2 → 2,3 轮数不变，3,4 → 1,2,3,4 轮数变多但新增的在前面），
// 改用轮的时间：晚于「上次写到的最后一轮」才是新内容。转换器以 movingWindow: true 声明。
//
// registry 记录里的 turnWindow = { first, last, count }：DSH 会话里已有轮次的首末时间与轮数
// （count 供续写时接着编轮号）。语义见 docs/architecture.md D29。

/** 转换结果的窗口（非 movingWindow 来源、或有轮缺时间 → null，沿用轮数基线）。 */
export function turnWindowOf(converted) {
  const turns = converted.movingWindow === true ? converted.turns : []
  if (turns.length === 0 || !turns.every((t) => Number.isFinite(t.time))) return null
  const times = turns.map((t) => t.time)
  return { first: Math.min(...times), last: Math.max(...times), count: turns.length }
}

/**
 * 本次窗口相对上次记录的增量：newTurns = 晚于 last 的轮数（来源已按时间排序，恒在末尾），
 * olderTurns = 早于 first 的轮数（append-only 日志插不进去，只能上报）。
 */
export function compareTurnWindow(turns, previous) {
  return {
    newTurns: turns.filter((t) => t.time > previous.last).length,
    olderTurns: turns.filter((t) => t.time < previous.first).length,
  }
}
