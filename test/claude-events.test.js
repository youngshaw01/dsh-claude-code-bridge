import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeClaudeEvent } from '../lib/claude-events.js'

test('normalizes init, assistant blocks, tool results, and final result', () => {
  assert.deepEqual(normalizeClaudeEvent({ type: 'system', subtype: 'init', session_id: 's1', cwd: 'D:\\repo', model: 'dsh', tools: ['Read'], permissionMode: 'dontAsk', claude_code_version: '2.1.81' }), [{
    type: 'init', sessionId: 's1', cwd: 'D:\\repo', model: 'dsh', version: '2.1.81', permissionMode: 'dontAsk', tools: ['Read'], mcpServers: [],
  }])
  const assistant = normalizeClaudeEvent({ type: 'assistant', session_id: 's1', message: { id: 'm1', content: [
    { type: 'thinking', thinking: 'think' },
    { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'a.txt' } },
  ] } })
  assert.equal(assistant[0].type, 'thinking')
  assert.equal(assistant[0].index, 0)
  assert.equal(assistant[1].type, 'tool_use')
  assert.equal(assistant[1].messageId, 'm1')
  const result = normalizeClaudeEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok', is_error: false }] } })
  assert.equal(result[0].type, 'tool_result')
  assert.equal(result[0].content, 'ok')
  const failure = normalizeClaudeEvent({ type: 'result', subtype: 'error_max_turns', is_error: false, errors: ['max turns'] })
  assert.equal(failure[0].subtype, 'error_max_turns')
  assert.equal(failure[0].text, 'max turns')
})

test('normalizes partial stream events without duplicating complete blocks', () => {
  const events = normalizeClaudeEvent({ type: 'stream_event', session_id: 's1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } } })
  assert.deepEqual(events, [{ type: 'text_delta', messageId: null, sessionId: 's1', index: 0, text: 'hello' }])
  const tool = normalizeClaudeEvent({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } } })
  assert.equal(tool[0].type, 'tool_input_delta')
  assert.equal(tool[0].partialJson, '{"path":')
})
