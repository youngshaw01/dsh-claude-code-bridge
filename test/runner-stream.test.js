import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { runClaudeCode } from '../lib/runner.js'

test('streams normalized Claude events and suppresses duplicate complete text', async () => {
  const raws = [
    { type: 'system', subtype: 'init', session_id: 's1', model: 'dsh', tools: ['Read'] },
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'm1' } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } },
    { type: 'assistant', session_id: 's1', message: { id: 'm1', content: [{ type: 'text', text: 'hello' }] } },
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'm2' } } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world' } } },
    { type: 'assistant', session_id: 's1', message: { id: 'm2', content: [{ type: 'text', text: 'world' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'hello', session_id: 's1', duration_ms: 10, num_turns: 1 },
  ]
  const subprocess = {
    async resolveExecutable(command) { return command },
    spawn() {
      return {
        stdout: Readable.from(raws.map(raw => `${JSON.stringify(raw)}\n`)),
        collected: { stderr: { readFrom: () => ({ text: '' }) } },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() {},
      }
    },
  }
  const events = []
  const result = await runClaudeCode({
    subprocess,
    state: { baseURL: 'http://127.0.0.1:1', token: 't', modelAlias: 'dsh', claudePath: 'claude' },
    prompt: 'hello',
    cwd: process.cwd(),
    signal: new AbortController().signal,
    permissionMode: 'dontAsk',
    allowedTools: 'Read',
    maxTurns: 2,
    timeoutMs: 5000,
    stream: true,
    onEvent: event => events.push(event),
  })
  assert.equal(result.ok, true)
  assert.equal(result.text, 'hello')
  assert.equal(events.filter(event => event.type === 'assistant').length, 0)
  assert.equal(events.filter(event => event.type === 'text_delta').length, 2)
  assert.equal(events.at(-1).type, 'result')
})

test('terminates the child when event publishing throws', async () => {
  let terminated = false
  const raws = [{ type: 'system', subtype: 'init', session_id: 's1', model: 'dsh', tools: [] }]
  const subprocess = {
    async resolveExecutable(command) { return command },
    spawn() {
      return {
        stdout: Readable.from(raws.map(raw => `${JSON.stringify(raw)}\n`)),
        collected: { stderr: { readFrom: () => ({ text: '' }) } },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate() { terminated = true },
      }
    },
  }
  await assert.rejects(runClaudeCode({
    subprocess,
    state: { baseURL: 'http://127.0.0.1:1', token: 't', modelAlias: 'dsh', claudePath: 'claude' },
    prompt: 'hello',
    cwd: process.cwd(),
    signal: new AbortController().signal,
    permissionMode: 'dontAsk',
    allowedTools: 'Read',
    maxTurns: 2,
    timeoutMs: 5000,
    stream: true,
    onEvent: () => { throw new Error('store disposed') },
  }), /store disposed/)
  assert.equal(terminated, true)
})
