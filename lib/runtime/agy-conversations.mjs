// lib/runtime/agy-conversations.mjs — 通过 Antigravity ConversationService 注册左侧边栏会话
//
// 读取 ~/.gemini/config/projects/*.json 建立 cwd → projectId 映射，并通过本地 Language Server 的
// Connect HTTP+JSON 接口 (/product.v1.ConversationService/CreateConversation) 将导入后的
// AGY 交接包创建为真实可续聊的左侧边栏会话。

import { readdir, readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function normalizePathKey(p) {
  if (typeof p !== 'string') return ''
  const unified = p.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

function uriToFsPath(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return ''
  const s = uri.trim()
  if (s.startsWith('file://')) {
    try {
      return normalizePathKey(fileURLToPath(s))
    } catch {
      return ''
    }
  }
  return normalizePathKey(s)
}

function extractProjectFolders(proj) {
  const resources = proj && proj.projectResources && Array.isArray(proj.projectResources.resources)
    ? proj.projectResources.resources
    : []
  const folders = []
  for (const r of resources) {
    if (!r || typeof r !== 'object') continue
    const uri = r.folderUri
      || (r.gitFolder && r.gitFolder.folderUri)
      || (r.localFolder && r.localFolder.folderUri)
    const fsPath = uriToFsPath(uri)
    if (fsPath && !folders.includes(fsPath)) folders.push(fsPath)
  }
  return folders
}

/**
 * 列出本机 Antigravity 项目（过滤 sidecar 内部虚拟项目与 default-cli-project）。
 */
export async function listAgyProjects({ home = homedir(), projectsDir } = {}) {
  const dir = projectsDir || join(home, '.gemini', 'config', 'projects')
  let names
  try {
    names = await readdir(dir)
  } catch {
    return []
  }

  const projects = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let parsed
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.id) continue
    if (parsed.sidecar || parsed.id === 'default-cli-project') continue
    projects.push({
      id: String(parsed.id),
      name: String(parsed.name || parsed.id),
      folders: extractProjectFolders(parsed),
    })
  }

  projects.sort((a, b) => {
    if (a.id === 'outside-of-project' && b.id !== 'outside-of-project') return 1
    if (b.id === 'outside-of-project' && a.id !== 'outside-of-project') return -1
    return a.name.localeCompare(b.name)
  })
  return projects
}

/**
 * 根据来源会话 cwd 最长前缀匹配 Antigravity 项目；未命中回落 outside-of-project。
 */
export function matchAgyProject(cwd, projects) {
  const list = Array.isArray(projects) ? projects : []
  const normCwd = normalizePathKey(cwd)
  let best = null
  let bestLen = -1

  if (normCwd) {
    for (const proj of list) {
      if (!proj || !Array.isArray(proj.folders)) continue
      for (const folder of proj.folders) {
        if (!folder) continue
        if (normCwd === folder || normCwd.startsWith(folder + '/')) {
          if (folder.length > bestLen) {
            bestLen = folder.length
            best = { id: proj.id, name: proj.name }
          }
        }
      }
    }
  }
  if (best) return best

  const fallback = list.find((p) => p && p.id === 'outside-of-project')
  return fallback ? { id: fallback.id, name: fallback.name } : null
}

function clipStr(text, max) {
  const s = String(text || '').trim()
  if (!s || s.length <= max) return s
  return s.slice(0, max) + '…'
}

/**
 * 构造注入新 AGY 会话的首条上下文提示，明确要求先只做中文就绪确认而不直接改动代码。
 */
export function buildImportedConversationPrompt(handoff) {
  const s = handoff && handoff.summary ? handoff.summary : {}
  const lines = [
    `[dsh-chat-import 跨智能体会话导入 | 来源: ${handoff.sourceFormat || s.sourceAgent || 'external'}]`,
    `原会话标题：${s.title || '(无标题)'}`,
    `工作区 (cwd)：${s.cwd || '(未知)'}`,
    `对话轮次：${s.turns ?? 0} / ${s.totalTurns ?? 0}（工具调用 ${s.toolCalls ?? 0} 次）`,
    `交接 Markdown：${handoff.markdownPath}`,
    `Interchange IR：${handoff.interchangePath}`,
  ]
  if (Array.isArray(s.touchedFiles) && s.touchedFiles.length > 0) {
    lines.push('涉及文件（前 15 个）：' + s.touchedFiles.slice(0, 15).join(', '))
  }
  if (s.lastUserPrompt) {
    lines.push('最近用户诉求：' + clipStr(s.lastUserPrompt, 400))
  }
  if (s.lastAssistantReply) {
    lines.push('最近助手结论：' + clipStr(s.lastAssistantReply, 500))
  }
  lines.push('')
  lines.push('说明：以上为你从外部智能体继承的历史任务上下文。当前请不要修改任何文件或执行命令；请先阅读上述交接文件，用简短中文确认已接手该任务上下文及当前所处状态，并等待用户发出下一步指令。')
  return lines.join('\n')
}

function parseLsEndpoint(lsAddress) {
  const clean = String(lsAddress || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  if (!clean) throw new Error('缺少 ANTIGRAVITY_LS_ADDRESS')
  const url = new URL('http://' + clean)
  return {
    hostname: url.hostname,
    port: Number(url.port) || 80,
  }
}

function postConnectJson({ hostname, port, path, csrfToken, payload }) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = httpRequest(
      {
        hostname,
        port,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'connect-protocol-version': '1',
          'x-antigravity-csrf-token': String(csrfToken || ''),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed
          try {
            parsed = text ? JSON.parse(text) : {}
          } catch {
            reject(new Error(`ConversationService 返回非 JSON (HTTP ${res.statusCode})`))
            return
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const msg = parsed && (parsed.message || parsed.error || parsed.code)
            reject(new Error(`ConversationService HTTP ${res.statusCode}${msg ? ': ' + msg : ''}`))
            return
          }
          resolve(parsed)
        })
      },
    )
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

/**
 * 调用 Antigravity ConversationService/CreateConversation 创建左侧边栏可见会话。
 */
export async function createAgyConversation({
  lsAddress,
  csrfToken,
  projectId,
  title,
  sourceFormat,
  handoff,
  model = 'flash',
} = {}) {
  if (!csrfToken) throw new Error('缺少 ANTIGRAVITY_CSRF_TOKEN')
  const endpoint = parseLsEndpoint(lsAddress)
  const resolvedTitle = clipStr(title || (handoff?.summary?.title) || `Imported (${sourceFormat || 'chat'})`, 120)
  const payload = {
    ...(projectId ? { projectId } : {}),
    title: resolvedTitle,
    tags: ['dsh-chat-import', `source:${sourceFormat || handoff?.sourceFormat || 'external'}`],
    ...(model ? { model } : {}),
    prompt: [{ text: buildImportedConversationPrompt(handoff || {}) }],
  }
  const data = await postConnectJson({
    hostname: endpoint.hostname,
    port: endpoint.port,
    path: '/product.v1.ConversationService/CreateConversation',
    csrfToken,
    payload,
  })
  const conv = data && data.conversation && typeof data.conversation === 'object' ? data.conversation : {}
  const convMeta = conv.metadata && typeof conv.metadata === 'object' ? conv.metadata : {}
  return {
    id: conv.id || null,
    projectId: convMeta.projectId || projectId || null,
    title: resolvedTitle,
    conversation: conv,
  }
}
