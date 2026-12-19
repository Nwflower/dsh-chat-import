// lib/runtime/session-reader.mjs — 独立会话读取与 IR 归一化引擎（零 DSH 依赖）
//
// 从任意受支持来源（文件、目录、SQLite 库、.zstd 压缩日志）读取会话并经各源纯转换器与
// dshEventsToIR 产出标准 Interchange v1 文档，供 MCP Server、CLI 与 AGY Handoff 共用。

import { readFile, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  convertAntigravityJsonl,
  convertChatgptJson,
  convertCherrystudioJsonl,
  convertClaudeJsonl,
  convertClineJson,
  convertCodeartsJson,
  convertCodebuddyJsonl,
  convertCodexJsonl,
  convertContinueJson,
  convertCopilotCliJsonl,
  convertCopilotVscodeJson,
  convertCrushJson,
  convertCursorJsonl,
  convertDshJsonl,
  convertGeminiJson,
  convertGooseJson,
  convertGrokbuildJson,
  convertHermesJson,
  convertJcodeJson,
  convertKilocodeJson,
  convertKimiWire,
  convertLocalJsonl,
  convertMimocodeJson,
  convertOmpJsonl,
  convertOpenclawJson,
  convertOpencodeJson,
  convertOpencoworkJson,
  convertPiJsonl,
  convertQoderJsonl,
  convertQwenJsonl,
  convertReasonixJsonl,
  convertTeleagentJson,
  convertTraeCnJson,
  convertTraeJson,
  convertVibeJson,
  convertWorkbuddyJsonl,
  convertZcodeJson,
  convertZedJson,
  dshEventsToIR,
  indexTaskMessages,
  parseAnnotationTitle,
  sniffInterchangeMarker,
} from '../convert/index.mjs'
import { convertGenericJson } from '../convert/generic.mjs'
import { fileFormatsForPath } from '../discovery/registry.mjs'
import { dshSessionLogVersion } from '../sources/dsh.mjs'
import { readCrushDb } from '../sources/crush.mjs'
import { readGooseDb } from '../sources/goose.mjs'
import { readHermesDb } from '../sources/hermes.mjs'
import { readKilocodeDb } from '../sources/kilocode.mjs'
import { readMimocodeDb } from '../sources/mimocode.mjs'
import { readOpencodeDb } from '../sources/opencode.mjs'
import { readOpencoworkDb } from '../sources/opencowork.mjs'
import { readTeleagentDb } from '../sources/teleagent.mjs'
import { readTraeDb } from '../sources/trae.mjs'
import { readTraeCnDb } from '../sources/trae-cn.mjs'
import { readZcodeDb } from '../sources/zcode.mjs'
import { readZedDb } from '../sources/zed.mjs'
import { decodeZstdTextSync, isZstdName } from '../zstd.mjs'

async function safeStat(p) {
  try {
    return await stat(p)
  } catch {
    return null
  }
}

async function readTextAuto(p) {
  if (isZstdName(p)) {
    return decodeZstdTextSync(await readFile(p))
  }
  return readFile(p, 'utf8')
}

async function readOptionalText(p) {
  try {
    return await readTextAuto(p)
  } catch {
    return null
  }
}

function stemOf(p) {
  return basename(String(p)).replace(/\.(jsonl|json|zst|zstd)$/i, '').replace(/\.jsonl$/i, '')
}

async function pickHighestDshLog(dir) {
  const entries = await readdir(dir)
  const logs = entries
    .map((name) => ({ name, version: dshSessionLogVersion(name) }))
    .filter((e) => e.version !== undefined)
    .sort((a, b) => (b.version - a.version) || (Number(/\.zstd$/i.test(a.name)) - Number(/\.zstd$/i.test(b.name))))
  if (logs.length === 0) throw new Error('目录中没有找到 DSH 会话日志（session[.vN].jsonl[.zstd]）：' + dir)
  return join(dir, logs[0].name)
}

async function readAntigravityBundle(inputPath, opts) {
  let transcriptPath = inputPath
  const st = await safeStat(inputPath)
  if (st && st.isDirectory()) {
    const candidate = join(inputPath, '.system_generated', 'logs', 'transcript.jsonl')
    if (await safeStat(candidate)) transcriptPath = candidate
  } else if (/\/conversations\/[^/]+\.(db|pb)$/i.test(inputPath.replace(/\\/g, '/'))) {
    const id = basename(inputPath).replace(/\.(db|pb)$/i, '')
    transcriptPath = join(dirname(dirname(inputPath)), 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
  }

  const raw = await readFile(transcriptPath, 'utf8')
  const normalized = transcriptPath.replace(/\\/g, '/')
  const m = normalized.match(/^(.*)\/brain\/([^/]+)\//)
  const antigravityId = m ? m[2] : stemOf(transcriptPath)
  const extra = { antigravityId, sourcePath: transcriptPath }

  if (m) {
    const rootDir = m[1]
    const brainDir = join(rootDir, 'brain', antigravityId)
    const annoRaw = await readOptionalText(join(rootDir, 'annotations', antigravityId + '.pbtxt'))
    if (annoRaw) {
      const annoTitle = parseAnnotationTitle(annoRaw)
      if (annoTitle) extra.annotationTitle = annoTitle
    }
    const msgDir = join(brainDir, '.system_generated', 'messages')
    try {
      const names = await readdir(msgDir)
      const recs = []
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const msgText = await readOptionalText(join(msgDir, name))
        if (!msgText) continue
        try { recs.push(JSON.parse(msgText)) } catch { /* 忽略单个畸形异步消息回执 */ }
      }
      if (recs.length > 0) extra.taskMessages = indexTaskMessages(recs)
    } catch {
      // messages 目录不存在是正常情况
    }
  }
  return {
    sourcePath: transcriptPath,
    converted: convertAntigravityJsonl(raw, { ...opts, ...extra }),
  }
}

async function detectFormat(inputPath) {
  const st = await safeStat(inputPath)
  if (!st) throw new Error('路径不存在: ' + inputPath)
  if (st.isDirectory()) {
    if (await safeStat(join(inputPath, 'summary.json'))) return 'grokbuild'
    if (await safeStat(join(inputPath, 'messages.jsonl'))) return 'vibe'
    if (await safeStat(join(inputPath, 'history.jsonl'))) return 'codearts'
    if ((await safeStat(join(inputPath, 'wire.jsonl'))) || (await safeStat(join(inputPath, 'agents', 'main', 'wire.jsonl')))) return 'kimi'
    if (await safeStat(join(inputPath, '.system_generated', 'logs', 'transcript.jsonl'))) return 'antigravity'
    const entries = await readdir(inputPath)
    if (entries.some((n) => dshSessionLogVersion(n) !== undefined)) return 'dsh4'
    if (await safeStat(join(inputPath, 'opencode.db'))) return 'opencode'
    throw new Error('无法从目录推断会话格式，请显式指定 format: ' + inputPath)
  }

  const head = isZstdName(inputPath) ? await readTextAuto(inputPath) : await readFile(inputPath, 'utf8')
  const marker = sniffInterchangeMarker(head)
  if (marker === 'generic') return 'generic'
  if (/\.db$|\.sqlite$/i.test(inputPath)) {
    const candidates = fileFormatsForPath(inputPath)
    if (candidates.length === 1) return candidates[0]
    if (basename(inputPath).toLowerCase() === 'opencode.db') return 'opencode'
  }
  if (/\/brain\/[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/i.test(inputPath.replace(/\\/g, '/'))) {
    return 'antigravity'
  }
  if (/\/conversations\/[^/]+\.(db|pb)$/i.test(inputPath.replace(/\\/g, '/'))) {
    return 'antigravity'
  }
  const byPath = fileFormatsForPath(inputPath)
  if (byPath.length === 1) return byPath[0]
  return 'local-jsonl'
}

const TEXT_CONVERTERS = {
  claude: (raw, p, o) => convertClaudeJsonl(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  cherrystudio: (raw, p, o) => convertCherrystudioJsonl(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  codex: (raw, p, o) => convertCodexJsonl(raw, { ...o, sourcePath: p }),
  cursor: (raw, p, o) => convertCursorJsonl(raw, { ...o, cursorId: stemOf(p), sourcePath: p }),
  gemini: (raw, p, o) => convertGeminiJson(raw, { ...o, sourcePath: p }),
  reasonix: (raw, p, o) => convertReasonixJsonl(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  pi: (raw, p, o) => convertPiJsonl(raw, { ...o, piId: stemOf(p), sourcePath: p }),
  omp: (raw, p, o) => convertOmpJsonl(raw, { ...o, ompId: stemOf(p), sourcePath: p }),
  openclaw: (raw, p, o) => convertOpenclawJson(raw, { ...o, sourcePath: p }),
  jcode: (raw, p, o) => convertJcodeJson(raw, { ...o, sourcePath: p }),
  qoder: (raw, p, o) => convertQoderJsonl(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  workbuddy: (raw, p, o) => convertWorkbuddyJsonl(raw, { ...o, workbuddyId: stemOf(p), sourcePath: p }),
  codebuddy: (raw, p, o) => convertCodebuddyJsonl(raw, { ...o, codebuddyId: stemOf(p), sourcePath: p }),
  qwen: (raw, p, o) => convertQwenJsonl(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  continue: (raw, p, o) => convertContinueJson(raw, { ...o, sourcePath: p }),
  cline: (raw, p, o) => convertClineJson(raw, { ...o, sourcePath: p }),
  'copilot-cli': (raw, p, o) => convertCopilotCliJsonl(raw, { ...o, sourcePath: p }),
  'copilot-vscode': (raw, p, o) => convertCopilotVscodeJson(raw, { ...o, sourcePath: p }),
  generic: (raw, p, o) => convertGenericJson(raw, { ...o, fileStem: stemOf(p), sourcePath: p }),
  'local-jsonl': (raw, p, o) => convertLocalJsonl(raw, { ...o, sourcePath: p }),
}

const DB_READERS = {
  opencode: { read: (p, o) => readOpencodeDb(p, o), convert: convertOpencodeJson },
  opencowork: { read: (p) => readOpencoworkDb(p), convert: convertOpencoworkJson },
  mimocode: { read: (p, o) => readMimocodeDb(p, o), convert: convertMimocodeJson },
  kilocode: { read: (p, o) => readKilocodeDb(p, o), convert: convertKilocodeJson },
  teleagent: { read: (p, o) => readTeleagentDb(p, o), convert: convertTeleagentJson },
  zcode: { read: (p) => readZcodeDb(p), convert: convertZcodeJson },
  hermes: { read: (p) => readHermesDb(p), convert: convertHermesJson },
  goose: { read: (p) => readGooseDb(p), convert: convertGooseJson },
  zed: { read: (p) => readZedDb(p), convert: convertZedJson },
  crush: { read: (p) => readCrushDb(p), convert: convertCrushJson },
  trae: { read: (p) => readTraeDb(p), convert: convertTraeJson },
  'trae-cn': { read: (p, o) => readTraeCnDb(p, o), convert: convertTraeCnJson, async: true },
}

function pickMultiSession(items, sessionId, format) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error(`${format} 中没有可读取的会话`)
  }
  if (sessionId) {
    const found = items.find((s) => {
      const id = s && (s.id || (s.meta && (s.meta.sourceId || s.meta.id)))
      return id === sessionId
    })
    if (!found) throw new Error(`在 ${format} 中未找到 sessionId=${sessionId}`)
    return found
  }
  return items[items.length - 1]
}

/**
 * 读取任意受支持格式的会话，并转换为标准 Interchange v1 IR。
 * @param {object} options { format?, path, sessionId?, fullHistory?, parseFormat? }
 */
export async function readSessionAsIR(options = {}) {
  if (!options || typeof options.path !== 'string' || !options.path.trim()) {
    throw new Error('path 参数必填')
  }
  const inputPath = options.path.trim()
  const format = !options.format || options.format === 'auto'
    ? await detectFormat(inputPath)
    : options.format
  const opts = {
    fullHistory: options.fullHistory === true,
    ...(options.parseFormat ? { parseFormat: options.parseFormat } : {}),
  }

  let sourcePath = inputPath
  let converted

  if (format === 'antigravity') {
    const res = await readAntigravityBundle(inputPath, opts)
    sourcePath = res.sourcePath
    converted = res.converted
  } else if (format === 'dsh' || format === 'dsh4') {
    const st = await safeStat(inputPath)
    const logPath = st && st.isDirectory() ? await pickHighestDshLog(inputPath) : inputPath
    sourcePath = logPath
    const raw = await readTextAuto(logPath)
    converted = convertDshJsonl(raw, { ...opts, sourcePath: logPath })
  } else if (format === 'grokbuild') {
    const st = await safeStat(inputPath)
    const dir = st && st.isDirectory() ? inputPath : dirname(inputPath)
    sourcePath = dir
    const summaryText = await readFile(join(dir, 'summary.json'), 'utf8')
    const chatText = (await readOptionalText(join(dir, 'chat_history.jsonl'))) || ''
    converted = convertGrokbuildJson(summaryText, chatText, { ...opts, sourcePath: dir })
  } else if (format === 'vibe') {
    const st = await safeStat(inputPath)
    const dir = st && st.isDirectory() ? inputPath : dirname(inputPath)
    sourcePath = dir
    const msgText = await readFile(join(dir, 'messages.jsonl'), 'utf8')
    const metaText = (await readOptionalText(join(dir, 'meta.json'))) || '{}'
    converted = convertVibeJson(msgText, metaText, { ...opts, sourcePath: dir })
  } else if (format === 'codearts') {
    const st = await safeStat(inputPath)
    const dir = st && st.isDirectory() ? inputPath : dirname(inputPath)
    sourcePath = dir
    const histText = await readFile(join(dir, 'history.jsonl'), 'utf8')
    const metaText = (await readOptionalText(join(dir, 'meta.json'))) || '{}'
    converted = convertCodeartsJson(histText, metaText, { ...opts, sourcePath: dir })
  } else if (format === 'kimi') {
    const st = await safeStat(inputPath)
    const dir = st && st.isDirectory() ? inputPath : dirname(inputPath)
    sourcePath = dir
    const rootWire = join(dir, 'wire.jsonl')
    const wirePath = (await safeStat(rootWire)) ? rootWire : join(dir, 'agents', 'main', 'wire.jsonl')
    const wireText = await readFile(wirePath, 'utf8')
    const stateText = await readOptionalText(join(dir, 'state.json'))
    let state = {}
    if (stateText) {
      try { state = JSON.parse(stateText) } catch { /* ignore */ }
    }
    converted = convertKimiWire(wireText, {
      ...opts,
      kimiId: basename(dir),
      cwd: state.cwd || state.workDir,
      title: state.custom_title || state.title,
      sourcePath: dir,
    })
  } else if (format === 'chatgpt') {
    const raw = await readFile(inputPath, 'utf8')
    const res = convertChatgptJson(raw, { ...opts, sourcePath: inputPath })
    if (res.skipReason) converted = res
    else converted = pickMultiSession(res.conversations, options.sessionId, 'chatgpt')
  } else if (DB_READERS[format]) {
    const entry = DB_READERS[format]
    const st = await safeStat(inputPath)
    let dbPath = inputPath
    if (st && st.isDirectory() && format === 'opencode') dbPath = join(inputPath, 'opencode.db')
    sourcePath = dbPath
    const list = entry.async ? await entry.read(dbPath, opts) : entry.read(dbPath, opts)
    const selected = pickMultiSession(list, options.sessionId, format)
    converted = entry.convert(JSON.stringify(selected), { ...opts, sourcePath: dbPath })
  } else if (TEXT_CONVERTERS[format]) {
    const raw = await readTextAuto(inputPath)
    converted = TEXT_CONVERTERS[format](raw, inputPath, opts)
  } else {
    throw new Error('不支持的来源格式: ' + format)
  }

  if (!converted || converted.skipReason) {
    throw new Error((converted && converted.skipReason) || '会话无可读取内容')
  }

  const ir = dshEventsToIR({
    meta: converted.meta,
    events: converted.events,
    title: converted.title,
    provider: converted.provider || format,
    model: converted.model,
  })
  if (!ir.turns || ir.turns.length === 0) {
    throw new Error('转换后没有任何有效对话轮次')
  }

  return {
    format: converted.detectedFormat || format,
    sourcePath,
    ir,
    stats: {
      turns: ir.turns.length,
      messages: converted.messages ?? ir.turns.length,
      toolCalls: converted.toolCalls ?? 0,
      skipped: converted.skipped ?? 0,
      ...ir.stats,
    },
  }
}
