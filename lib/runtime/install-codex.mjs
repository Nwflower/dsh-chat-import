import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeAtomic } from '../atomic-write.mjs'
import { codexHome } from './commit-codex.mjs'

const source = fileURLToPath(new URL('../../integrations/codex/', import.meta.url))
const skill = 'skills/dsh-chat-import/SKILL.md'

async function existing(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

// Own only the two stdio keys. Refuse ambiguous edits instead of dropping TOML.
function configure(text, server) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(newline)
  const header = /^\s*\[\s*mcp_servers\s*\.\s*["']?dsh-chat-import["']?\s*\]\s*(?:#.*)?$/
  // A TOML multiline string may itself contain examples of MCP tables.
  let delimiter
  const visible = lines.map(line => {
    if (delimiter) {
      if (line.includes(delimiter)) delimiter = undefined
      return false
    }
    const marker = line.match(/^\s*[^#=]+?=\s*("{3}|'{3})/)
    if (marker && !line.slice(marker[0].length).includes(marker[1])) delimiter = marker[1]
    return true
  })
  if (delimiter) throw new Error('Unclosed multiline string in config.toml')
  let start = lines.findIndex((line, i) => visible[i] && header.test(line))
  if (start < 0) {
    if (lines.at(-1)) lines.push('')
    start = lines.length
    lines.push('[mcp_servers.dsh-chat-import]', '')
  }
  const missing = new Set(['command', 'args'])
  for (let i = start + 1; i < lines.length; i++) {
    if (visible[i] === false) continue
    if (/^\s*\[/.test(lines[i])) break
    const match = /^(\s*(command|args)\s*=\s*)(.*)$/.exec(lines[i])
    if (!match) continue
    const [, prefix, key, value] = match
    const suffix = value.match(/^(?:"(?:\\.|[^"\\])*"|'[^']*'|\[(?:[^#"']|"(?:\\.|[^"\\])*"|'[^']*')*\])(\s*(?:#.*)?)$/)
    if (!suffix) throw new Error('Unsupported config.toml entry: ' + key)
    lines[i] = prefix + JSON.stringify(server[key]) + suffix[1]
    missing.delete(key)
  }
  lines.splice(start + 1, 0, ...Array.from(missing, key => key + ' = ' + JSON.stringify(server[key])))
  return lines.join(newline)
}

export async function installCodexPlugin(options = {}) {
  const home = codexHome(options)
  const pluginDir = resolve(options.pluginDir || join(home, 'plugins', 'dsh-chat-import'))
  const configPath = join(home, 'config.toml')
  const dryRun = options.dryRun === true
  const cli = fileURLToPath(new URL('../../bin/dsh-chat-import.mjs', import.meta.url))
  const mcpConfig = JSON.parse(await readFile(join(source, '.mcp.json'), 'utf8'))
  if (!options.useNpx) mcpConfig.mcpServers['dsh-chat-import'] = { command: process.execPath, args: [cli, 'mcp'] }
  const old = await existing(configPath)
  const config = configure(old || '', mcpConfig.mcpServers['dsh-chat-import'])
  const manifest = '.codex-plugin/plugin.json'
  const contents = new Map([
    [join(pluginDir, manifest), await readFile(join(source, manifest), 'utf8')],
    [join(pluginDir, '.mcp.json'), JSON.stringify(mcpConfig, null, 2) + '\n'],
    [join(pluginDir, skill), await readFile(join(source, skill), 'utf8')],
    [join(home, skill), await readFile(join(source, skill), 'utf8')],
  ])
  const changes = []
  for (const [path, data] of contents) {
    const current = await existing(path)
    if (current === data) continue
    if (current !== null && !options.force && !dryRun) throw new Error('Use --force to update ' + path)
    changes.push([path, data])
  }
  if (config !== old) changes.push([configPath, config])
  if (!dryRun) {
    for (const [path, data] of changes) {
      await mkdir(dirname(path), { recursive: true })
      await writeAtomic(path, data, { mode: 0o600 })
    }
  }
  return { target: 'codex', pluginDir, configPath, dryRun, files: [...contents.keys()], mcpConfig }
}
