// lib/runtime/agy-handoff.mjs — 为 AGY（Antigravity）生成任务交接包并落盘（零 DSH 依赖）
//
// 遵循架构决策：不向闭源 protobuf 的 conversations/*.db 盲目写库，而是：
//   1. 读取任意来源会话（Codex / Grok / opencode / Claude / DSH / AGY）→ Interchange v1 IR
//   2. 生成结构化交接 Markdown（.handoff.md）+ 便携 Interchange JSON（.interchange.json）
//   3. 落盘到目标工作区 <cwd>/.agent/handoffs/ 或 ~/.gemini/antigravity/scratch/dsh-chat-import-handoffs/
//   4. 给出 `agy -i` 启动指令，避免篡改任何既有会话

import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { writeAtomic } from '../atomic-write.mjs'
import { serializeHandoffBundle } from '../export/handoff-bundle.mjs'
import { readSessionAsIR } from './session-reader.mjs'

async function isDirectory(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false
  try {
    const st = await stat(dir)
    return st.isDirectory()
  } catch {
    return false
  }
}

async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

function sanitizeSlug(value) {
  const s = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return s || 'session'
}

async function resolveOutDir({ outDir, targetCwd, irCwd, home, env }) {
  if (typeof outDir === 'string' && outDir.trim()) return outDir.trim()
  if (await isDirectory(targetCwd)) return join(targetCwd, '.agent', 'handoffs')
  if (await isDirectory(irCwd)) return join(irCwd, '.agent', 'handoffs')
  const agyHome = (env && typeof env.ANTIGRAVITY_HOME === 'string' && env.ANTIGRAVITY_HOME.trim())
    ? env.ANTIGRAVITY_HOME.trim()
    : join(home, '.gemini', 'antigravity')
  return join(agyHome, 'scratch', 'dsh-chat-import-handoffs')
}

async function chooseUniquePaths(outDir, baseSlug, force) {
  const mk = (suffix) => ({
    markdownPath: join(outDir, `${baseSlug}${suffix}.handoff.md`),
    interchangePath: join(outDir, `${baseSlug}${suffix}.interchange.json`),
  })
  if (force) return mk('')
  let candidate = mk('')
  if (!(await exists(candidate.markdownPath)) && !(await exists(candidate.interchangePath))) {
    return candidate
  }
  for (let n = 2; n < 1000; n++) {
    candidate = mk(`-${n}`)
    if (!(await exists(candidate.markdownPath)) && !(await exists(candidate.interchangePath))) {
      return candidate
    }
  }
  throw new Error('无法分配不冲突的交接文件名: ' + baseSlug)
}

/**
 * 读取外部会话并生成 AGY 交接包（支持 dryRun 预览）。
 */
export async function createAgyHandoff(options = {}) {
  const home = options.home || homedir()
  const env = options.env || process.env
  const dryRun = options.dryRun === true || options.preview === true

  const read = await readSessionAsIR({
    format: options.format,
    path: options.path,
    sessionId: options.sessionId,
    fullHistory: options.fullHistory === true,
    parseFormat: options.parseFormat,
  })

  const bundle = serializeHandoffBundle(read.ir, {
    targetAgent: 'antigravity',
    maxTurns: options.maxTurns,
    includeToolOutputs: options.includeToolOutputs !== false,
    maxToolOutputChars: options.maxToolOutputChars,
  })

  const outDir = await resolveOutDir({
    outDir: options.outDir,
    targetCwd: options.targetCwd || options.cwd,
    irCwd: read.ir.meta.cwd,
    home,
    env,
  })
  const baseSlug = sanitizeSlug(`${read.format}-${read.ir.meta.sourceId || read.ir.meta.id}`)
  const { markdownPath, interchangePath } = await chooseUniquePaths(outDir, baseSlug, options.force === true)

  if (!dryRun) {
    await mkdir(outDir, { recursive: true })
    await writeAtomic(markdownPath, bundle.markdown)
    await writeAtomic(interchangePath, bundle.interchangeJson)
  }

  return {
    mode: 'handoff',
    targetAgent: 'antigravity',
    dryRun,
    sourceFormat: read.format,
    sourcePath: read.sourcePath,
    outDir,
    markdownPath,
    interchangePath,
    summary: bundle.summary,
    degradations: bundle.degradations,
    launchCommand: `agy -i "Read and continue the task from ${markdownPath}"`,
  }
}
