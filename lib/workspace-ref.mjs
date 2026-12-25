// lib/workspace-ref.mjs — 工作区主目录的跨代字段读取（host 面）
//
// DSH <0.4 的 Workspace 有 path 字段；0.4 的 workspace 存储域 v3 把目录移进环境表，
// Workspace 只留 defaultEnvironmentId，主目录要经 registry.environments.mainDirectory(id) 读。
// 这里收口两种形状，调用方只拿目录字符串；取不到返回 undefined（由调用方如实上报未归组）。

export function workspaceDirectory(workspaceRegistry, workspace) {
  if (!workspace || typeof workspace !== 'object') return undefined
  if (typeof workspace.path === 'string' && workspace.path) return workspace.path
  if (typeof workspace.cwd === 'string' && workspace.cwd) return workspace.cwd
  const environmentId = workspace.defaultEnvironmentId
  const environments = workspaceRegistry && workspaceRegistry.environments
  if (typeof environmentId === 'string' && environmentId
    && environments && typeof environments.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(environmentId)
      if (typeof directory === 'string' && directory) return directory
    } catch {
      // 环境记录缺失或服务瞬时不可用：与未知工作区同口径（调用方据 reason 上报）
    }
  }
  return undefined
}
