import { existsSync } from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { normalizeClaudeEvent } from './claude-events.js'

async function* readNdjson(stream, maxLineBytes, onOversizedLine) {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let skipping = false
  for await (const chunk of stream) {
    buffer += decoder.write(chunk)
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/u, '')
      buffer = buffer.slice(newline + 1)
      if (skipping) {
        skipping = false
        continue
      }
      if (Buffer.byteLength(line) > maxLineBytes) {
        onOversizedLine?.()
        continue
      }
      yield line
    }
    if (Buffer.byteLength(buffer) > maxLineBytes) {
      skipping = true
      buffer = ''
      onOversizedLine?.()
    }
  }
  buffer += decoder.end()
  if (buffer && !skipping && Buffer.byteLength(buffer) <= maxLineBytes) yield buffer
}

function nodeCandidates() {
  const candidates = [process.env.DSH_NODE_EXECUTABLE, process.env.CLAUDE_CODE_NODE_PATH]
  if (process.platform === 'win32' && process.versions.electron) {
    const root = path.dirname(process.execPath)
    candidates.push(path.join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'))
  }
  return candidates.filter(Boolean)
}

export async function resolveClaudeInvocation(claudePath, subprocess, nodePath) {
  const resolved = await subprocess.resolveExecutable(claudePath)
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    const cli = path.join(path.dirname(resolved), 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    if (!existsSync(cli)) throw new Error('Claude Code shim has no sibling cli.js; set CLAUDE_CODE_CLI_PATH to claude.exe or cli.js')
    const command = nodePath || nodeCandidates().find(candidate => existsSync(candidate)) || 'node'
    return { command: await subprocess.resolveExecutable(command), prefixArgs: [cli] }
  }
  if (/\.js$/i.test(resolved)) {
    const command = nodePath || nodeCandidates().find(candidate => existsSync(candidate)) || 'node'
    return { command: await subprocess.resolveExecutable(command), prefixArgs: [resolved] }
  }
  if (process.platform === 'win32' && /\.ps1$/i.test(resolved)) return { command: await subprocess.resolveExecutable('pwsh'), prefixArgs: ['-NoProfile', '-File', resolved] }
  return { command: resolved, prefixArgs: [] }
}

export function claudeEnvironment(state, runId) {
  return {
    CLAUDE_CODE_OAUTH_TOKEN: undefined,
    ANTHROPIC_FOUNDRY_API_KEY: undefined,
    ANTHROPIC_BEDROCK_BASE_URL: undefined,
    ANTHROPIC_VERTEX_BASE_URL: undefined,
    ANTHROPIC_CUSTOM_HEADERS: runId ? `X-DSH-Claude-Run: ${runId}` : undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined,
    CLAUDE_CODE_USE_FOUNDRY: undefined,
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
  }
}

export function claudeArgv(invocation, { prompt, modelAlias, permissionMode, allowedTools, maxTurns, stream = false, resumeSessionId, persistSession = false, systemPrompt }) {
  const argv = [
    invocation.command,
    ...invocation.prefixArgs,
    '-p', prompt,
    '--model', modelAlias,
    '--output-format', stream ? 'stream-json' : 'json',
    '--permission-mode', permissionMode,
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
  ]
  if (resumeSessionId) argv.push('--resume', resumeSessionId)
  else if (!persistSession) argv.push('--no-session-persistence')
  if (stream) argv.push('--verbose', '--include-partial-messages')
  if (allowedTools) argv.push('--tools', allowedTools, '--allowedTools', allowedTools)
  if (maxTurns) argv.push('--max-turns', String(maxTurns))
  if (systemPrompt) argv.push('--append-system-prompt', systemPrompt)
  return argv
}

export function parseClaudeResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter(line => line.trim())
  for (let index = lines.length - 1; index >= 0; index--) {
    let value
    try { value = JSON.parse(lines[index]) } catch { continue }
    if (value?.type === 'result') return value
  }
  throw new Error('Claude Code did not return a JSON result')
}

function boundedText(value, limit = 200_000) {
  const text = String(value || '')
  return text.length > limit ? `${text.slice(0, limit - 1)}\n…[truncated]` : text
}

export async function runClaudeCode({ subprocess, state, prompt, cwd, signal, permissionMode, allowedTools, maxTurns, timeoutMs, nodePath, stream = false, onEvent, resumeSessionId, persistSession = false, runId, systemPrompt }) {
  if (!String(prompt || '').trim()) throw new Error('prompt must not be empty')
  const invocation = await resolveClaudeInvocation(state.claudePath || 'claude', subprocess, nodePath)
  const argv = claudeArgv(invocation, { prompt, modelAlias: state.modelAlias, permissionMode, allowedTools, maxTurns, stream, resumeSessionId, persistSession, systemPrompt })
  const controller = new AbortController()
  let timedOut = false
  const forwardAbort = () => controller.abort(signal.reason)
  if (signal.aborted) forwardAbort()
  else signal.addEventListener('abort', forwardAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error('Claude Code execution timed out'))
  }, timeoutMs)
  let handle
  let settled = false
  try {
    try {
      handle = subprocess.spawn({
        argv,
        cwd,
        env: claudeEnvironment(state, runId),
        stdio: {
          stdin: 'ignore',
          stdout: stream ? 'pipe' : { maxBytes: 4 * 1024 * 1024, spill: { maxBytes: 16 * 1024 * 1024 } },
          stderr: { maxBytes: 1024 * 1024, spill: { maxBytes: 4 * 1024 * 1024 } },
        },
        graceMs: 5000,
        signal: controller.signal,
      })
    } catch (cause) {
      throw new Error(`Could not start Claude Code (${invocation.command}): ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    controller.signal.addEventListener('abort', () => handle.terminate(), { once: true })
    let streamedResult
    if (stream) {
      const partialBlocks = new Set()
      let currentMessageId = null
      const lines = readNdjson(handle.stdout, 4 * 1024 * 1024, () => onEvent?.({ type: 'error', message: 'Claude Code emitted an oversized NDJSON line; it was skipped.' }))
      try {
        for await (const line of lines) {
          if (!line.trim()) continue
          let raw
          try { raw = JSON.parse(line) } catch { continue }
          if (raw?.type === 'stream_event' && raw.event?.type === 'message_start') currentMessageId = raw.event.message?.id || raw.message_id || null
          for (const event of normalizeClaudeEvent(raw)) {
            const key = `${event.sessionId || raw.session_id || ''}:${event.messageId || currentMessageId || ''}:${event.index}`
            if (event.type === 'text_delta' || event.type === 'thinking_delta' || event.type === 'tool_input_delta') partialBlocks.add(key)
            if ((event.type === 'assistant' || event.type === 'thinking') && partialBlocks.has(key)) continue
            if (event.type === 'result') streamedResult = event
            onEvent?.(event)
          }
        }
      } catch (cause) {
        handle.terminate()
        throw cause
      }
    }
    let outcome
    try {
      outcome = await handle.done
    } catch (cause) {
      throw new Error(`Claude Code process failed (${invocation.command}): ${cause instanceof Error ? cause.message : String(cause)}`)
    }
    if (timedOut) throw new Error('Claude Code execution timed out')
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error('Claude Code execution cancelled')
    const stdout = stream ? '' : handle.collected.stdout?.readFrom(0).text || ''
    const stderr = handle.collected.stderr?.readFrom(0).text || ''
    if (outcome.exitCode !== 0) throw new Error(`Claude Code exited with code ${outcome.exitCode}${stderr.trim() ? `: ${stderr.trim().slice(-4000)}` : ''}`)
    const result = stream ? streamedResult : normalizeClaudeEvent(parseClaudeResult(stdout))[0]
    if (!result) throw new Error('Claude Code did not return a result event')
    if (result.subtype !== 'success' || result.isError) {
      const detail = result.text || `Claude Code reported ${result.subtype || 'an error'}`
      throw new Error(String(detail))
    }
    settled = true
    return {
      ok: true,
      text: boundedText(result.text || '(Claude Code returned no text)'),
      sessionId: result.sessionId || null,
      durationMs: Number(result.durationMs) || 0,
      numTurns: Number(result.numTurns) || 0,
      permissionDenials: Number(result.permissionDenials) || 0,
      cwd,
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forwardAbort)
    if (handle && !settled) handle.terminate()
  }
}
