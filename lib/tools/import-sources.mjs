// lib/tools/import-sources.mjs — import_chat 的来源 spec 表
//
// buildImportSources(ctx, registryDir) 产出全部来源 spec，由 lib/toolkit.mjs 的
// makeImportChatTool 收敛为单一 import_chat 分发器并登记进 IMPORT_SPECS（面板 / 命令
// 复用同一 spec）。spec 字段契约：
//   format / sourceLabel   来源短名（= import_chat 的 format 枚举值）与人类可读标签
//   convert / readText     纯函数转换器；readText 覆盖默认 ctx.fs.readText（DSH 的 zstd）
//   io                     自带编排的来源：file / dir（导入）、previewFile / previewDir（预览）、
//                          alwaysBatch（单文件也恒批量，一库多会话）/ fileBatch（按文件判定批量）/
//                          dirSingle（目录本身是一个会话；单会话导入器自行派生参数）
//   derive                 args（按文件派生转换参数，可 async）/ collect（目录批量的选材）
//   registry               dir + fingerprintKeys（改变转换产物的参数，换值须重导）
//   label                  批量结果文案的单位与跳过原因（缺省「文件」）
//   multiSession           一库多会话且导入器按 args.sessionIds 过滤：面板 / 命令多选时只导所选，
//                          import_chat 的 sessionIds 参数描述也由它派生
// 缺省 io 的来源走 lib/import-core.mjs 的标准状态机（importTranscript / importDirectory）。
// 特殊形态来源（chatgpt / grokbuild / hermes / kimi）的编排在 lib/import-variants.mjs；
// 库类来源的编排与预览在 lib/sources/<src>.mjs；文件型来源的旁读派生在 ./source-derive.mjs。

import {
  convertClaudeJsonl, convertChatgptJson, convertCursorJsonl,
  convertGeminiJson, convertReasonixJsonl, convertPiJsonl, convertOmpJsonl, convertOpencodeJson,
  convertAntigravityJsonl,
  convertMimocodeJson, convertKilocodeJson, convertZcodeJson, convertGrokbuildJson, convertOpenclawJson, convertJoyclawJson, convertJcodeJson,
  convertOpencoworkJson, convertTeleagentJson,
  convertHermesJson, convertKimiWire, convertQoderJsonl, convertWorkbuddyJsonl, convertQwenJsonl, convertDshJsonl, convertLocalJsonl,
  convertContinueJson, convertClineJson, convertGooseJson, convertZedJson, convertCrushJson, convertTraeJson, convertTraeCnJson, convertVibeJson,
  convertCodeartsJson, convertCodebuddyJsonl, convertCherrystudioJsonl, convertOfficeaceJson, convertAutoclawJson,
  convertDoubaoSession, convertTodaySession, convertCopilotVscodeJson, convertCopilotCliJsonl,
} from '../convert/index.mjs'
import { importVibeFile, importVibeDirectory, previewVibeFile, previewVibeDirectory, vibeIsSessionDir } from '../sources/vibe.mjs'
import {
  importCodeartsFile, importCodeartsDirectory, previewCodeartsFile, previewCodeartsDirectory, codeartsIsSessionDir,
} from '../sources/codearts.mjs'
import {
  importOfficeaceFile, importOfficeaceDirectory, previewOfficeaceFile, previewOfficeaceDirectory, officeaceIsSessionDir,
} from '../sources/officeace.mjs'
import { importAutoclawFile, importAutoclawDirectory, previewAutoclawFile, previewAutoclawDirectory } from '../sources/autoclaw.mjs'
import { importGooseFile, importGooseDirectory, previewGooseFile, previewGooseDirectory } from '../sources/goose.mjs'
import { importZedFile, importZedDirectory, previewZedFile, previewZedDirectory } from '../sources/zed.mjs'
import { importCodexFile, importCodexDirectory, previewCodexFile, previewCodexDirectory } from '../sources/codex.mjs'
import { importCrushFile, importCrushDirectory, crushDeriveArgs, previewCrushFile, previewCrushDirectory } from '../sources/crush.mjs'
import { importOpencodeFile, importOpencodeDirectory, previewOpencodeFile, previewOpencodeDirectory } from '../sources/opencode.mjs'
import { importOpencoworkFile, importOpencoworkDirectory, previewOpencoworkFile, previewOpencoworkDirectory } from '../sources/opencowork.mjs'
import { importMimocodeFile, importMimocodeDirectory, previewMimocodeFile, previewMimocodeDirectory } from '../sources/mimocode.mjs'
import { importTeleagentFile, importTeleagentDirectory, previewTeleagentFile, previewTeleagentDirectory } from '../sources/teleagent.mjs'
import { importKilocodeFile, importKilocodeDirectory, previewKilocodeFile, previewKilocodeDirectory } from '../sources/kilocode.mjs'
import { importZcodeFile, importZcodeDirectory, previewZcodeFile, previewZcodeDirectory } from '../sources/zcode.mjs'
import { importTraeFile, importTraeDirectory, previewTraeFile, previewTraeDirectory } from '../sources/trae.mjs'
import { importTraeCnFile, importTraeCnDirectory, previewTraeCnFile, previewTraeCnDirectory } from '../sources/trae-cn.mjs'
import { importDoubaoDirectory, previewDoubaoDirectory } from '../sources/doubao.mjs'
import { importTodayDirectory, previewTodayDirectory } from '../sources/today.mjs'
import {
  importQwenDbFile, importQwenDbDirectory, previewQwenDbFile, previewQwenDbDirectory,
} from '../sources/qwen.mjs'
import { clineDeriveArgs, collectClineFiles } from '../sources/cline.mjs'
import { copilotVscodeDeriveArgs, collectCopilotVscodeFiles } from '../sources/copilot-vscode.mjs'
import { collectCopilotCliFiles } from '../sources/copilot-cli.mjs'
import { readDshText, collectDshFiles } from '../sources/dsh.mjs'
import { collectFiles, collectJsonFiles, DESTINATION_FINGERPRINT_KEYS, importTranscript, previewTranscript } from '../import-core.mjs'
import { grokbuildIsSessionDir, fsStatOf } from '../discovery/session-dirs.mjs'
import {
  importChatgptFile, importChatgptDirectory,
  importGrokbuildSession, importGrokbuildDirectory,
  importHermesFile, importHermesDirectory, hermesFileArgs,
  importKimiFile, importKimiDirectory, kimiDeriveArgs, kimiIsSessionDir,
  previewChatgptFile, previewChatgptDirectory,
  previewGrokbuildSession, previewGrokbuildDirectory,
  previewHermesFile, previewHermesDirectory,
  previewKimiFile, previewKimiDirectory,
} from '../import-variants.mjs'
import {
  targetPath, fileStem, cursorDeriveArgs, antigravityDeriveArgs, collectAntigravityTranscripts,
  collectReasonixFiles, reasonixDeriveArgs, openclawDeriveArgs, continueDeriveArgs,
} from './source-derive.mjs'

// 压缩感知来源的参数指纹键：fullHistory 改变转换产物（写不写原生压缩检查点 / 是否
// 尊重上下文压缩），换值须重导。
const FULL_HISTORY_KEYS = Object.freeze(['fullHistory'])

// 一库多会话来源的批量文案：结果按「会话」计，零回合会话按「无用户回合」跳过。
const SESSION_LABEL = Object.freeze({ batch: '会话', skipped: '无用户回合' })

// 自带 host 面编排的来源的 io 四件套：[导入单文件, 导入目录, 预览单文件, 预览目录]；
// opts 是透传给导入编排的选项（registryDir / fingerprintKeys——落盘与预算标注由导入编排
// 自己经 lib/import-core.mjs 完成，不经这里注入），预览零副作用、不需要它。
function sourceIo([importFile, importDir, previewFile, previewDir], opts, extra = {}) {
  return {
    file: (c, t, a) => importFile(c, t, a, opts),
    dir: (c, d, a) => importDir(c, d, a, opts),
    previewFile,
    previewDir,
    ...extra,
  }
}

export function buildImportSources(ctx, registryDir) {
  // 与来源无关的投放参数（工作区 / restamp）并入每个来源的参数指纹：面板拖放换工作区时
  // 不能被「源未变」短路径当成同一份导入（toolkit 的默认编排另在 spec 汇合处追加同一组键）。
  const destinationKeys = DESTINATION_FINGERPRINT_KEYS
  const registry = Object.freeze({ dir: registryDir, fingerprintKeys: destinationKeys })
  const fullHistoryRegistry = Object.freeze({ dir: registryDir, fingerprintKeys: [...FULL_HISTORY_KEYS, ...destinationKeys] })
  // host 面编排的公共选项：registry 目录（参数指纹键按来源另给）
  const hostOpts = Object.freeze({ registryDir, fingerprintKeys: destinationKeys })
  const fullHistoryOpts = Object.freeze({ ...hostOpts, fingerprintKeys: [...FULL_HISTORY_KEYS, ...destinationKeys] })
  // 文件名 stem 作源 id 的派生：{ [key]: stem }
  const stemArgs = (key) => (target) => ({ [key]: fileStem(targetPath(ctx, target)) })

  return [
    // claude：文件名 stem 传给转换器做「主 transcript」判定（subagent/workflow 辅助
    // transcript 记录携带父 sessionId，按它建会话会与主 transcript 撞 id 导致主内容被
    // 跳过）。cwd 权威映射在转换层（无 cwd 记录时输出 cwdHint slug，importTranscript
    // 消费 resolveClaudeCwd）。includeToolUseResult 改变转换产物（要不要并入
    // toolUseResult sidecar），与 fullHistory 同入指纹。
    {
      format: 'claude',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Claude Code',
      convert: convertClaudeJsonl,
      registry: { dir: registryDir, fingerprintKeys: [...FULL_HISTORY_KEYS, 'includeToolUseResult', ...DESTINATION_FINGERPRINT_KEYS] },
      derive: { args: stemArgs('fileStem') },
    },
    // cherrystudio：Claude 同构记录 + 流式快照折叠（convert/cherrystudio.mjs）。
    // 主转录判定、cwd 映射与 claude 同源；源侧无压缩记录，不声明 fullHistory
    //（见 test/full-history-surface.test.mjs 的 KNOWN_GAPS）。
    {
      format: 'cherrystudio',
      sourceLabel: 'Cherry Studio',
      convert: convertCherrystudioJsonl, convertOfficeaceJson, convertAutoclawJson,
      registry: { dir: registryDir, fingerprintKeys: [...DESTINATION_FINGERPRINT_KEYS] },
      derive: { args: stemArgs('fileStem') },
    },
    // codex：rollout 文件（新版会把一个会话拆成多个分页文件）——任意一页都解析整链一次
    // 导入（幂等键 = 链首页路径），目录模式按 thread 分组批量。
    {
      format: 'codex',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Codex/ChatGPT',
      io: sourceIo([importCodexFile, importCodexDirectory, previewCodexFile, previewCodexDirectory], fullHistoryOpts),
      registry: fullHistoryRegistry,
    },
    // chatgpt：conversations.json 恒批量（目录模式扫描 .json）
    {
      format: 'chatgpt',
      sourceLabel: 'ChatGPT',
      convert: convertChatgptJson,
      io: {
        file: (c, t, a) => importChatgptFile(c, t, a, { registryDir }),
        dir: (c, d, a) => importChatgptDirectory(c, d, a, { registryDir }),
        previewFile: previewChatgptFile,
        previewDir: previewChatgptDirectory,
        alwaysBatch: true,
      },
      registry,
    },
    {
      format: 'cursor',
      sourceLabel: 'Cursor',
      convert: convertCursorJsonl,
      registry,
      derive: { args: (target) => cursorDeriveArgs(ctx, target) },
    },
    // gemini：单会话 .json（非 JSONL），目录收集走 collectJsonFiles
    { format: 'gemini', sourceLabel: 'Gemini CLI', convert: convertGeminiJson, derive: { collect: collectJsonFiles }, registry },
    // antigravity：导入输入是 brain/<id>/.system_generated/logs/transcript.jsonl；标题与
    // 异步任务回执在同级目录，由 derive.args 旁读（见 ./source-derive.mjs）。
    {
      format: 'antigravity',
      sourceLabel: 'Antigravity',
      convert: convertAntigravityJsonl,
      registry,
      derive: {
        collect: collectAntigravityTranscripts,
        args: (target) => antigravityDeriveArgs(ctx, target),
      },
    },
    // reasonix：stem 作源 id；sidecar meta / 桌面版 .titles.json / WAL 旁读见 ./source-derive.mjs
    {
      format: 'reasonix',
      sourceLabel: 'Reasonix',
      convert: convertReasonixJsonl,
      registry,
      derive: {
        collect: collectReasonixFiles,
        args: (target) => reasonixDeriveArgs(ctx, target),
      },
    },
    // opencode：一库多会话（单 .db 文件也恒批量）；目录模式自动定位 opencode.db
    {
      format: 'opencode',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'opencode',
      convert: convertOpencodeJson,
      io: sourceIo([importOpencodeFile, importOpencodeDirectory, previewOpencodeFile, previewOpencodeDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // openCoWork / NextCoWork：一个 format、两种 SQLite schema；读取层按关键列识别
    // legacy content/sort_order 与 next parts/ordinal，一库多会话恒批量。
    {
      format: 'opencowork',
      sourceLabel: 'openCoWork',
      convert: convertOpencoworkJson,
      io: sourceIo([importOpencoworkFile, importOpencoworkDirectory, previewOpencoworkFile, previewOpencoworkDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // opencode 的三个 fork（SQLite 三表 schema 同构 / 超集），读取 / 导入 / 预览复用
    // opencode 管线，各自差异（库文件名、provider 标签、会话过滤）收在
    // lib/sources/<src>.mjs 与 lib/convert/<src>.mjs：
    //   mimocode  —— mimocode.db，session 表无 model 列，过滤后台任务会话；
    //   kilocode  —— ~/.local/share/kilo/kilo.db，跳过子会话 / 归档会话；
    //   teleagent —— TeleAgent/users/<账户>/teleagent.db（多账户目录，支持账户目录 / users/ / 数据根逐账户导入）。
    {
      format: 'mimocode',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'mimocode',
      convert: convertMimocodeJson,
      io: sourceIo([importMimocodeFile, importMimocodeDirectory, previewMimocodeFile, previewMimocodeDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    {
      format: 'kilocode',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Kilo Code',
      convert: convertKilocodeJson,
      io: sourceIo([importKilocodeFile, importKilocodeDirectory, previewKilocodeFile, previewKilocodeDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    {
      format: 'teleagent',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'TeleAgent',
      convert: convertTeleagentJson,
      io: sourceIo([importTeleagentFile, importTeleagentDirectory, previewTeleagentFile, previewTeleagentDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // Trae Work：VS Code 风格 state.vscdb（ItemTable）一库多会话；目录模式覆盖
    // Trae User 根、workspaceStorage/globalStorage 以及单个 workspace 数据库。导入复用
    // opencode 编排，按 sessionIds 过滤。
    {
      format: 'trae',
      sourceLabel: 'Trae Work',
      convert: convertTraeJson,
      io: sourceIo([importTraeFile, importTraeDirectory, previewTraeFile, previewTraeDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // Trae CN：国内版新版客户端的会话正文在 ModularData/ai-agent/database.db 的
    // SQLCipher v4 加密库（旧版 vscdb 路径由上面的 trae 覆盖）。密钥来自本地密钥
    // 文件或宿主环境变量。目录模式接受 ModularData/ai-agent 根。
    {
      format: 'trae-cn',
      sourceLabel: 'Trae CN',
      convert: convertTraeCnJson,
      io: sourceIo([importTraeCnFile, importTraeCnDirectory, previewTraeCnFile, previewTraeCnDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // 豆包桌面版：库是 Chromium IndexedDB 的 LevelDB **目录**（不是单文件），一库多会话恒批量。
    // 目录模式接受「用户数据根 / profile / IndexedDB 目录 / 具体库目录」；只有本地确实缓存了
    // 正文的会话会被列出与导入（豆包的历史正文留在服务端），见 lib/sources/doubao.mjs。
    {
      format: 'doubao',
      sourceLabel: 'Doubao',
      convert: convertDoubaoSession,
      io: sourceIo(
        [importDoubaoDirectory, importDoubaoDirectory, previewDoubaoDirectory, previewDoubaoDirectory],
        hostOpts,
        { alwaysBatch: true },
      ),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // Today（Today CN 桌面版）：同族 Chromium IndexedDB LevelDB 目录，一库多会话恒批量。
    // 目录模式接受「用户数据根 / IndexedDB 目录 / 具体库目录」；会话列表与标题在服务端，
    // 本地只缓存最近打开过的对话正文，见 lib/sources/today.mjs。
    {
      format: 'officeace',
      sourceLabel: 'OfficeAce',
      convert: convertOfficeaceJson,
      io: sourceIo([importOfficeaceFile, importOfficeaceDirectory, previewOfficeaceFile, previewOfficeaceDirectory], hostOpts, { dirSingle: officeaceIsSessionDir }),
      registry,
      label: SESSION_LABEL,
    },
    // autoclaw：智谱 AutoClaw（zwork）桌面端按账户的 runtime.sqlite（neutral-session 条目表）。
    // 一库多会话恒批量；目录模式覆盖 userData 根 / 账户目录 / runtime 目录 / 库文件本身。
    // 压缩感知来源：fullHistory 决定发不发原生压缩检查点，进参数指纹。
    {
      format: 'autoclaw',
      fullHistory: true,
      sourceLabel: 'autoclaw',
      convert: convertAutoclawJson,
      io: sourceIo([importAutoclawFile, importAutoclawDirectory, previewAutoclawFile, previewAutoclawDirectory], fullHistoryOpts, { alwaysBatch: true }),
      registry: fullHistoryRegistry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    {
      format: 'today',
      sourceLabel: 'Today',
      convert: convertTodaySession,
      io: sourceIo(
        [importTodayDirectory, importTodayDirectory, previewTodayDirectory, previewTodayDirectory],
        hostOpts,
        { alwaysBatch: true },
      ),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // Mistral Vibe CLI：~/.vibe/logs/session/<session_dir>/（messages.jsonl + meta.json）；
    // 会话目录本身是一个会话（dirSingle）
    {
      format: 'vibe',
      sourceLabel: 'Mistral Vibe',
      convert: convertVibeJson,
      io: sourceIo([importVibeFile, importVibeDirectory, previewVibeFile, previewVibeDirectory], fullHistoryOpts, { dirSingle: vibeIsSessionDir }),
      registry: fullHistoryRegistry,
      label: SESSION_LABEL,
    },
    // CodeArts Desktop（华为云码道桌面客户端）：~/.codearts/kernel/sessions/<启动桶>/<session-uuid>/（history.jsonl +
    // meta.json）。会话目录是两层（外层启动桶，内层会话），目录批量递归下钻收集。
    // 源没有压缩边界语义 → 不进 fullHistory 参数族（避免「换参数须重导」的空洞口）。
    {
      format: 'codearts',
      sourceLabel: 'CodeArts Desktop',
      convert: convertCodeartsJson,
      io: sourceIo([importCodeartsFile, importCodeartsDirectory, previewCodeartsFile, previewCodeartsDirectory], hostOpts, { dirSingle: codeartsIsSessionDir }),
      registry,
      label: SESSION_LABEL,
    },
    // zcode：z.ai 官方 CLI 会话库 ~/.zcode/cli/db/db.sqlite（SQLite 权威索引）+ 旧版
    // transcript.jsonl 回退。一库多会话恒批量；目录模式自动定位 db.sqlite（无递归）；
    // zcode://<id> 伪路径走默认库只导该会话（derive 从 path 提取 zcodeId，
    // importZcodeFile 还会从原始 args.path 兜底再取一次）。
    {
      format: 'zcode',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'zcode',
      convert: convertZcodeJson,
      io: sourceIo([importZcodeFile, importZcodeDirectory, previewZcodeFile, previewZcodeDirectory], fullHistoryOpts, { alwaysBatch: true }),
      registry: fullHistoryRegistry,
      derive: {
        args: (target) => {
          const p = targetPath(ctx, target)
          return typeof p === 'string' && p.startsWith('zcode://') ? { zcodeId: p.slice('zcode://'.length) } : {}
        },
      },
      label: SESSION_LABEL,
      multiSession: true,
    },
    // grokbuild：会话目录（含 summary.json + chat_history.jsonl）→ 单会话；
    // sessions/archived_sessions 根（递归扫 summary.json）→ 批量。
    {
      format: 'grokbuild',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Grok Build',
      convert: convertGrokbuildJson,
      io: {
        file: (c, t, a) => importGrokbuildSession(c, t, a, fullHistoryOpts),
        dir: (c, d, a) => importGrokbuildDirectory(c, d, a, fullHistoryOpts),
        previewFile: previewGrokbuildSession,
        previewDir: previewGrokbuildDirectory,
        dirSingle: (c, target) => grokbuildIsSessionDir(fsStatOf(c), targetPath(c, target)),
      },
      registry: fullHistoryRegistry,
      label: SESSION_LABEL,
    },
    {
      format: 'openclaw',
      sourceLabel: 'OpenClaw',
      convert: convertOpenclawJson,
      registry,
      derive: { args: (target) => openclawDeriveArgs(ctx, target) },
    },
    // JoyClaw：与 pi 同族（内置 openclaw 用 pi 0.66.1 的 SessionManager 落盘），转换共用
    // pi-family 引擎；原生 compaction（firstKeptEntryId）→ 同为压缩感知来源，fullHistory 进指纹。
    // 标题走 sessions.json 的 displayName（openclawDeriveArgs 现取，见 source-derive.mjs）。
    {
      format: 'joyclaw',
      fullHistory: true,
      sourceLabel: 'JoyClaw',
      convert: convertJoyclawJson,
      registry: fullHistoryRegistry,
      derive: { args: (target) => openclawDeriveArgs(ctx, target, 'joyclawId') },
    },
    // jcode：~/.jcode/sessions 下的会话 JSON（每文件一个完整会话快照，title 常为 null、
    // 会话名在 short_name）。无伴读索引，命名由转换器自身取；目录批量走默认状态机递归
    // 收集 session_*.json。
    {
      format: 'jcode',
      sourceLabel: 'jcode',
      convert: convertJcodeJson,
      registry,
      // 只收 session_*.json：coord.json / req.json 是运行状态文件，.bak 是备份。
      derive: {
        collect: (c, d, o, r) => collectFiles(c, d, o, r, (e) => /^session_[^\\/]+\.json$/i.test(e.name)),
      },
    },
    // hermes：~/.hermes/state.db（SQLite 权威索引，恒批量）+ sessions/*.jsonl 回退
    //（db 不可用时）。.db 单文件恒批量；单 .jsonl = 单会话；目录优先 state.db、不可用则
    // 递归扫 .jsonl。
    {
      format: 'hermes',
      sourceLabel: 'Hermes',
      convert: convertHermesJson,
      io: {
        file: (c, t, a) => importHermesFile(c, t, a, { registryDir }),
        dir: (c, d, a) => importHermesDirectory(c, d, a, { registryDir }),
        previewFile: previewHermesFile,
        previewDir: previewHermesDirectory,
        fileBatch: (c, target) => /\.db$/i.test(String(targetPath(c, target))),
      },
      derive: { args: (target) => hermesFileArgs(ctx, target) },
      registry,
      label: SESSION_LABEL,
    },
    // pi：活动分支（叶→根）重建、compaction 默认尊重；头行缺失时用文件名 stem 作稳定源 id
    {
      format: 'pi',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Pi Coding Agent',
      convert: convertPiJsonl,
      registry: fullHistoryRegistry,
      derive: { args: stemArgs('piId') },
    },
    // omp（oh-my-pi）：与 pi 同族（转换共用 lib/convert/pi-family.mjs）。除压缩检查点外，
    // fullHistory 还决定要不要按 reset_boundary（/clear）切掉清空点之前的内容。
    {
      format: 'omp',
      fullHistory: true,
      sourceLabel: 'oh-my-pi',
      convert: convertOmpJsonl,
      registry: fullHistoryRegistry,
      derive: { args: stemArgs('ompId') },
    },
    // kimi：会话目录（旧 wire.jsonl 或新 agents/main/wire.jsonl）视作单源（dirSingle，
    // 单会话导入器内部派生 kimiId/cwd/title），sessions 根走批量；subagents/ 子代理
    // wire 不并入主线程。单 wire.jsonl 文件由 derive.args 预先派生。
    {
      format: 'kimi',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Kimi CLI',
      convert: convertKimiWire,
      io: {
        file: (c, t, a) => importKimiFile(c, t, a, { registryDir, fingerprintKeys: FULL_HISTORY_KEYS }),
        dir: (c, d, a) => importKimiDirectory(c, d, a, { registryDir, fingerprintKeys: FULL_HISTORY_KEYS }),
        previewFile: previewKimiFile,
        previewDir: previewKimiDirectory,
        dirSingle: kimiIsSessionDir,
      },
      derive: { args: (target) => kimiDeriveArgs(ctx, target) },
      registry: fullHistoryRegistry,
      label: SESSION_LABEL,
    },
    // qoder：文件名 stem 传给转换器做「主 transcript」判定（<sessionId>/subagents/*.jsonl
    // 辅助 transcript 记录携带父 sessionId）
    {
      format: 'qoder',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Qoder CLI',
      convert: convertQoderJsonl,
      registry: fullHistoryRegistry,
      derive: { args: stemArgs('fileStem') },
    },
    // workbuddy：文件名 stem（session-uuid）作稳定源 id 兜底（事件内 sessionId 优先）
    { format: 'workbuddy', sourceLabel: 'WorkBuddy', convert: convertWorkbuddyJsonl, registry, derive: { args: stemArgs('workbuddyId') } },
    // codebuddy（CodeBuddy Code CLI）：与 workbuddy 同族（buddy-family 引擎），文件名 stem
    // （sessionId）作稳定源 id 兜底（事件内 sessionId 优先）
    { format: 'codebuddy', sourceLabel: 'CodeBuddy Code', convert: convertCodebuddyJsonl, registry, derive: { args: stemArgs('codebuddyId') } },
    // qwen（千问办公 / Qwen Work）：一代 .jsonl 单会话（文件名 stem 与记录 sessionId 一致性
    // 由转换器校验：双 slug 副本一致、辅助/异构转写不一致被跳过）；二代 2.9.x 的 agents.db
    // 一库多会话（恒批量，支持 qwen://<id> 伪路径与 sessionIds 过滤）。
    {
      format: 'qwen',
      sourceLabel: 'Qwen Work',
      convert: convertQwenJsonl,
      io: {
        file: (c, t, a) => /\.db$/i.test(String(targetPath(c, t)))
          ? importQwenDbFile(c, t, a, { registryDir })
          : importTranscript(c, t, a, convertQwenJsonl, { registryDir }),
        dir: (c, d, a) => importQwenDbDirectory(c, d, a, { registryDir }),
        previewFile: (c, t, a) => /\.db$/i.test(String(targetPath(c, t)))
          ? previewQwenDbFile(c, t, a)
          : previewTranscript(c, t, a, convertQwenJsonl),
        previewDir: previewQwenDbDirectory,
        fileBatch: (c, t) => /\.db$/i.test(String(targetPath(c, t))),
      },
      derive: {
        args: (target) => {
          const p = targetPath(ctx, target)
          return typeof p === 'string' && p.startsWith('qwen://') ? { qwenId: p.slice('qwen://'.length) } : stemArgs('fileStem')(target)
        },
      },
      registry,
      multiSession: true,
    },
    {
      format: 'continue',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Continue',
      convert: convertContinueJson,
      registry: fullHistoryRegistry,
      derive: { args: (target) => continueDeriveArgs(ctx, target) },
    },
    {
      format: 'copilot-vscode',
      sourceLabel: 'Copilot VS Code',
      convert: convertCopilotVscodeJson,
      registry,
      derive: {
        args: (target) => copilotVscodeDeriveArgs(ctx, target),
        collect: collectCopilotVscodeFiles,
      },
    },
    // copilot-cli：events.jsonl 一流一会话（cwd / 会话 id 在 session.start 里，无需旁读派生）；
    // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
    {
      format: 'copilot-cli',
      fullHistory: true,
      sourceLabel: 'Copilot CLI',
      convert: convertCopilotCliJsonl,
      registry: fullHistoryRegistry,
      derive: { collect: collectCopilotCliFiles },
    },
    // cline：元数据 DB 优先（<dataDir>/db/sessions.db 的 sessions 表：cwd/started_at/
    // metadata_json.title），manifest 的 metadata.title 补齐权威标题；现代目录导入只收
    // <sessionId>.messages.json，legacy VS Code globalStorage 目录则收
    // tasks/<id>/api_conversation_history.json（manifest / compaction / 子代理消息文件不当作会话）
    {
      format: 'cline',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Cline',
      convert: convertClineJson,
      registry: fullHistoryRegistry,
      derive: {
        args: (target) => clineDeriveArgs(ctx, target),
        collect: collectClineFiles,
      },
    },
    // goose：会话库 <dataDir>/sessions/sessions.db（一库多会话恒批量）。旧版
    // sessions/*.jsonl 不读——上游只在首次建库时全量迁移且不删除旧文件，读它会与库里的
    // 同一批会话重复导入。目录模式定位 sessions.db（无递归）。
    {
      format: 'goose',
      sourceLabel: 'Goose',
      convert: convertGooseJson,
      io: sourceIo([importGooseFile, importGooseDirectory, previewGooseFile, previewGooseDirectory], hostOpts, { alwaysBatch: true }),
      registry,
      label: SESSION_LABEL,
      multiSession: true,
    },
    // zed：Agent 线程库 <data_dir>/threads/threads.db（单表 threads + zstd blob，一库多线程
    // 恒批量）。子代理线程（parent_id 非空）由读取层跳过；目录模式自动定位 threads.db。
    {
      format: 'zed',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Zed',
      convert: convertZedJson,
      io: sourceIo([importZedFile, importZedDirectory, previewZedFile, previewZedDirectory], fullHistoryOpts, { alwaysBatch: true }),
      registry,
      label: { ...SESSION_LABEL, batch: '线程' },
      multiSession: true,
    },
    // crush：库在**项目里**（<项目>/.crush/crush.db），用户级目录只有 JSON 状态 → 一库多
    // 会话恒批量；目录模式接受「项目目录」或「数据目录」；cwd 由 projects.json 反查。
    {
      format: 'crush',
      // 压缩感知来源：fullHistory 改变转换产物（写不写原生压缩检查点），进参数指纹
      fullHistory: true,
      sourceLabel: 'Crush',
      convert: convertCrushJson,
      io: sourceIo([importCrushFile, importCrushDirectory, previewCrushFile, previewCrushDirectory], fullHistoryOpts, { alwaysBatch: true }),
      registry: fullHistoryRegistry,
      derive: { args: (target) => crushDeriveArgs(ctx, target) },
      label: SESSION_LABEL,
      multiSession: true,
    },
    // dsh：.zstd 由 fzstd 纯 JS 解压后走同一转换器；目录递归收集 session.jsonl(.zstd)。
    // 按日志代次拆两项（dsh = V0–V3 / dsh4 = V4+）：转换器同一个，目录收集按代次谓词过滤，
    // 面板来源列表因此能分别只看 V3 / V4。
    {
      format: 'dsh',
      sourceLabel: 'DSH V3',
      convert: convertDshJsonl,
      readText: readDshText,
      derive: { collect: (c, d, o, r) => collectDshFiles(c, d, o, r, (v) => v < 4) },
      registry,
    },
    {
      format: 'dsh4',
      sourceLabel: 'DSH V4',
      convert: convertDshJsonl,
      readText: readDshText,
      derive: { collect: (c, d, o, r) => collectDshFiles(c, d, o, r, (v) => v >= 4) },
      registry,
    },
    // 本地 JSONL：任意 .jsonl 路径，转换器按路径特征 + 内容自动识别，也可用 parseFormat
    // 参数强制指定解析器。不是面板来源（发现层不产出 local-jsonl 条目）。
    { format: 'local-jsonl', sourceLabel: 'Local JSONL', convert: convertLocalJsonl, registry },
  ]
}
