// lib/agent-start.mjs — 会话启动监听的两代宿主事件名
//
// DSH 0.4.0 移除了 agent/session-start；agent/created 成为「Agent 已发布／会话生命周期开始」
// 的入口（payload 多一个 source）。更早的宿主有的两个事件都在（agent/created 先发），有的
// 已经只剩 agent/created（如 0.2.3-alpha.3）。
// 这里同时订阅两代并以 Agent 对象做 WeakSet 去重：旧宿主上不会为同一 Agent 处理两次，
// 新宿主上只有 agent/created 会来。handler 的（异步）失败由调用方自行捕获并上报。
//
// 新宿主以 serial 派发 agent/created：逐个等待监听器返回的 Promise，等完才放会话进入空闲。
// 耗时的工作不要放进返回的 Promise，自行转到后台。

export function onAgentSessionStart(ctx, handler) {
  const seen = new WeakSet()
  const run = (payload) => {
    const agent = payload && payload.agent
    if (agent && typeof agent === 'object') {
      if (seen.has(agent)) return undefined
      seen.add(agent)
    }
    return handler(payload)
  }
  ctx.on('agent/created', run)
  ctx.on('agent/session-start', run)
}
