// lib/agent-start.mjs — 会话启动监听的两代宿主事件名
//
// DSH 0.4.0 移除了 agent/session-start；agent/created 成为「Agent 已发布／会话生命周期开始」
// 的入口（payload 多一个 source）。旧宿主（0.1–0.3）两个事件都在，且 agent/created 先发。
// 这里同时订阅两代并以 Agent 对象做 WeakSet 去重：旧宿主上不会为同一 Agent 处理两次，
// 新宿主上只有 agent/created 会来。handler 的（异步）失败由调用方自行捕获并上报。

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
