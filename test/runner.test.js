import test from 'node:test'
import assert from 'node:assert/strict'
import { claudeArgv, claudeEnvironment, parseClaudeResult, runClaudeCode } from '../lib/runner.js'

const state = {
  baseURL: 'http://127.0.0.1:12345',
  token: 'loopback-token',
  modelAlias: 'dsh',
  claudePath: process.execPath,
}

function fakeSubprocess(result, exitCode = 0) {
  const calls = []
  return {
    calls,
    async resolveExecutable(command) { return command === 'node' ? process.execPath : command },
    spawn(spec) {
      calls.push(spec)
      return {
        collected: {
          stdout: { readFrom: () => ({ text: `${JSON.stringify(result)}\n` }) },
          stderr: { readFrom: () => ({ text: '' }) },
        },
        done: Promise.resolve({ exitCode, signal: null }),
        terminate() {},
      }
    },
  }
}

test('builds an isolated Claude Code argv and environment', () => {
  const argv = claudeArgv({ command: 'claude', prefixArgs: [] }, {
    prompt: 'hello',
    modelAlias: 'dsh',
    permissionMode: 'acceptEdits',
    allowedTools: 'Read,Edit',
    maxTurns: 5,
  })
  assert.equal(argv[0], 'claude')
  assert.ok(argv.includes('--setting-sources'))
  assert.equal(argv[argv.indexOf('--setting-sources') + 1], '')
  assert.equal(argv[argv.indexOf('--tools') + 1], 'Read,Edit')
  assert.equal(argv[argv.indexOf('--max-turns') + 1], '5')
  const withPrompt = claudeArgv({ command: 'claude', prefixArgs: [] }, { prompt: 'hello', modelAlias: 'dsh', permissionMode: 'acceptEdits', systemPrompt: 'Use DSH skills' })
  assert.equal(withPrompt[withPrompt.indexOf('--append-system-prompt') + 1], 'Use DSH skills')
  const env = claudeEnvironment(state)
  assert.equal(env.ANTHROPIC_BASE_URL, state.baseURL)
  assert.equal(env.ANTHROPIC_API_KEY, state.token)
  assert.equal(claudeEnvironment(state, 'run-1').ANTHROPIC_CUSTOM_HEADERS, 'X-DSH-Claude-Run: run-1')
})

test('uses resume without disabling session persistence', () => {
  const argv = claudeArgv({ command: 'claude', prefixArgs: [] }, {
    prompt: 'continue',
    modelAlias: 'dsh',
    permissionMode: 'dontAsk',
    allowedTools: 'Read',
    maxTurns: 5,
    resumeSessionId: 'claude-session-1',
    persistSession: true,
  })
  assert.equal(argv[argv.indexOf('--resume') + 1], 'claude-session-1')
  assert.ok(!argv.includes('--no-session-persistence'))
})

test('runs Claude Code through the subprocess contract and returns final metadata', async () => {
  const subprocess = fakeSubprocess({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's1', duration_ms: 1200, num_turns: 2, permission_denials: [] })
  const result = await runClaudeCode({ subprocess, state, prompt: 'hello', cwd: process.cwd(), signal: new AbortController().signal, permissionMode: 'acceptEdits', allowedTools: 'Read', maxTurns: 5, timeoutMs: 5000 })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'done')
  assert.equal(result.numTurns, 2)
  assert.equal(subprocess.calls[0].cwd, process.cwd())
  assert.equal(subprocess.calls[0].env.ANTHROPIC_AUTH_TOKEN, state.token)
})

test('treats non-success subtypes as failures even when is_error is false', async () => {
  const subprocess = fakeSubprocess({ type: 'result', subtype: 'error_max_turns', is_error: false, errors: ['max turns reached'] })
  await assert.rejects(runClaudeCode({ subprocess, state, prompt: 'hello', cwd: process.cwd(), signal: new AbortController().signal, permissionMode: 'acceptEdits', allowedTools: 'Read', maxTurns: 1, timeoutMs: 5000 }), /max turns reached/)
})

test('parses the last result object from noisy stdout', () => {
  const value = parseClaudeResult('log line\n{"type":"system","subtype":"init"}\n{"type":"result","subtype":"success","result":"ok"}\n')
  assert.equal(value.result, 'ok')
})
