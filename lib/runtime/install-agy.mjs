// lib/runtime/install-agy.mjs — 安装 / 预览 AGY（Antigravity）原生插件包
//
// 把 integrations/antigravity/ 复制或链接到 ~/.gemini/config/plugins/dsh-chat-import/
// 并按当前运行时生成 mcp_config.json（默认指向当前 node + bin/dsh-chat-import.mjs mcp，
// 传 useNpx: true 时写 npx -y dsh-chat-import mcp）。支持 dryRun 零副作用预览。

import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from '../atomic-write.mjs'

const DEFAULT_SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'integrations', 'antigravity')
const DEFAULT_CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'dsh-chat-import.mjs')

async function pathExists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

export function renderAgyMcpConfig({ useNpx = false, nodePath = process.execPath, cliPath = DEFAULT_CLI_PATH } = {}) {
  return {
    mcpServers: {
      import: useNpx
        ? { command: 'npx', args: ['-y', '@ai-workspace-lab/dsh-chat-import', 'mcp'] }
        : { command: nodePath, args: [cliPath, 'mcp'] },
    },
  }
}

/**
 * 安装 AGY 原生插件包至 ~/.gemini/config/plugins/dsh-chat-import（或指定 pluginDir）。
 */
export async function installAgyPlugin(options = {}) {
  const home = options.home || homedir()
  const sourceDir = options.sourceDir ? resolve(options.sourceDir) : DEFAULT_SOURCE_DIR
  const pluginDir = options.pluginDir
    ? resolve(options.pluginDir)
    : join(home, '.gemini', 'config', 'plugins', 'dsh-chat-import')
  const dryRun = options.dryRun === true
  const force = options.force === true

  if (!(await pathExists(join(sourceDir, 'plugin.json')))) {
    throw new Error('找不到 AGY 插件模板目录: ' + sourceDir)
  }

  const mcpConfig = renderAgyMcpConfig({
    useNpx: options.useNpx === true,
    nodePath: options.nodePath || process.execPath,
    cliPath: options.cliPath || DEFAULT_CLI_PATH,
  })
  const mcpText = JSON.stringify(mcpConfig, null, 2) + '\n'
  const pluginMeta = JSON.parse(await readFile(join(sourceDir, 'plugin.json'), 'utf8'))

  const files = [
    join(pluginDir, 'plugin.json'),
    join(pluginDir, 'mcp_config.json'),
    join(pluginDir, 'skills', 'dsh-chat-import', 'SKILL.md'),
    join(pluginDir, 'rules', 'chat-import-handoff.md'),
  ]
  const srcSidecar = join(sourceDir, 'sidecars', 'chat-import', 'sidecar.json')
  if (await pathExists(srcSidecar)) {
    files.push(join(pluginDir, 'sidecars', 'chat-import', 'sidecar.json'))
  }

  if (!dryRun) {
    if ((await pathExists(pluginDir)) && !force) {
      throw new Error('目标插件目录已存在（传入 force: true / --force 覆盖更新）: ' + pluginDir)
    }
    if (force && (await pathExists(pluginDir))) {
      await rm(pluginDir, { recursive: true, force: true })
    }
    await mkdir(pluginDir, { recursive: true })
    await cp(sourceDir, pluginDir, { recursive: true })
    await writeAtomic(join(pluginDir, 'mcp_config.json'), mcpText)
    const sidecarPath = join(pluginDir, 'sidecars', 'chat-import', 'sidecar.json')
    if (await pathExists(sidecarPath)) {
      const sidecar = JSON.parse(await readFile(sidecarPath, 'utf8'))
      sidecar.command = options.useNpx === true ? 'npx' : (options.nodePath || process.execPath)
      sidecar.args = options.useNpx === true
        ? ['-y', '@ai-workspace-lab/dsh-chat-import', 'ui']
        : [options.cliPath || DEFAULT_CLI_PATH, 'ui']
      await writeAtomic(sidecarPath, JSON.stringify(sidecar, null, 2) + '\n')
    }
  }

  return {
    target: 'antigravity',
    name: pluginMeta.name,
    version: pluginMeta.version,
    sourceDir,
    pluginDir,
    dryRun,
    files,
    mcpConfig,
    nextStep: `agy plugin validate --strict ${pluginDir}`,
  }
}
