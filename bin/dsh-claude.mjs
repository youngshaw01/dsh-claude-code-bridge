#!/usr/bin/env node
import { access, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import process from 'node:process'

function defaultStatePath() {
  if (process.env.DSH_PROFILE_DIR) return path.join(process.env.DSH_PROFILE_DIR, '.plugin-state', 'claude-code-bridge', 'runtime.json')
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'profiles', process.env.DSH_PROFILE || 'desktop', '.plugin-state', 'claude-code-bridge', 'runtime.json')
}

async function exists(file) {
  try { await access(file); return true } catch { return false }
}

async function findOnPath(command) {
  if (command.includes('/') || command.includes('\\') || path.isAbsolute(command)) return command
  const extensions = process.platform === 'win32'
    ? [...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';'), '']
    : ['']
  for (const directory of String(process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`)
      if (await exists(candidate)) return candidate
    }
  }
  return command
}

function validateState(value) {
  if (!value || value.version !== 1) throw new Error('unsupported state version')
  if (typeof value.token !== 'string' || !value.token) throw new Error('state is missing a bridge token')
  let url
  try { url = new URL(value.baseURL) } catch { throw new Error('state has an invalid baseURL') }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password) {
    throw new Error('state baseURL must be an unauthenticated loopback HTTP URL')
  }
  return value
}

async function requireExecutable(command) {
  const resolved = await findOnPath(command)
  if (!await exists(resolved)) throw new Error(`Claude Code executable not found: ${resolved}`)
  return resolved
}

async function invocation(claudePath) {
  const resolved = await requireExecutable(claudePath)
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    const cli = path.join(path.dirname(resolved), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    if (await exists(cli)) return { command: process.execPath, prefixArgs: [cli] }
    throw new Error('this Windows Claude Code shim has no sibling cli.js; set CLAUDE_CODE_CLI_PATH to claude.exe or cli.js')
  }
  if (/\.js$/i.test(resolved)) return { command: process.execPath, prefixArgs: [resolved] }
  if (process.platform === 'win32' && /\.ps1$/i.test(resolved)) return { command: await requireExecutable('pwsh'), prefixArgs: ['-NoProfile', '-File', resolved] }
  return { command: resolved, prefixArgs: [] }
}

async function health(state) {
  const response = await fetch(`${state.baseURL}/health`, {
    headers: { 'x-api-key': state.token },
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  })
  if (!response.ok) {
    let detail = ''
    try { detail = (await response.json()).error || '' } catch {}
    throw new Error(`bridge health check failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
  }
  return response.json()
}

const args = process.argv.slice(2)
let stateFile = defaultStatePath()
let doctor = false
const passthrough = []
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--state') {
    stateFile = args[++index]
    if (!stateFile) throw new Error('--state requires a path')
  } else if (args[index] === '--doctor') {
    doctor = true
  } else if (args[index] === '--') {
    passthrough.push(...args.slice(index + 1))
    break
  } else {
    passthrough.push(args[index])
  }
}

let state
try {
  state = validateState(JSON.parse(await readFile(stateFile, 'utf8')))
} catch (cause) {
  console.error(`Claude Code bridge is not ready: ${cause.message}`)
  console.error(`Expected runtime state at ${stateFile}`)
  process.exit(1)
}

try {
  const status = await health(state)
  const selected = await invocation(process.env.CLAUDE_CODE_CLI_PATH || state.claudePath || 'claude')
  if (doctor) {
    console.log(JSON.stringify({ ok: true, statePath: stateFile, provider: status.provider, model: status.model, modelAlias: state.modelAlias, baseURL: state.baseURL, claudeCommand: selected.command, claudeArgsPrefix: selected.prefixArgs, health: status }, null, 2))
    process.exit(0)
  }
  const env = { ...process.env }
  for (const key of [
    'CLAUDE_CODE_OAUTH_TOKEN',
    'ANTHROPIC_FOUNDRY_API_KEY',
    'ANTHROPIC_BEDROCK_BASE_URL',
    'ANTHROPIC_VERTEX_BASE_URL',
    'ANTHROPIC_CUSTOM_HEADERS',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
  ]) delete env[key]
  Object.assign(env, {
    ANTHROPIC_BASE_URL: state.baseURL,
    ANTHROPIC_AUTH_TOKEN: state.token,
    ANTHROPIC_API_KEY: state.token,
    ANTHROPIC_MODEL: state.modelAlias,
    ANTHROPIC_SMALL_FAST_MODEL: state.modelAlias,
    ANTHROPIC_DEFAULT_SONNET_MODEL: state.modelAlias,
    ANTHROPIC_DEFAULT_OPUS_MODEL: state.modelAlias,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: state.modelAlias,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_AUTOUPDATE: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  })
  const child = spawn(selected.command, [...selected.prefixArgs, ...passthrough], { env, stdio: 'inherit' })
  child.on('error', cause => {
    console.error(`Could not start Claude Code: ${cause.message}`)
    process.exit(1)
  })
  child.on('exit', code => process.exit(code ?? 1))
} catch (cause) {
  console.error(`Claude Code bridge check failed: ${cause.message}`)
  process.exit(1)
}
