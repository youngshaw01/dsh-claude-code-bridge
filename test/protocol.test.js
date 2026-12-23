import test from 'node:test'
import assert from 'node:assert/strict'
import { AnthropicAccumulator, AnthropicStreamEmitter, estimateInputTokens, toDshRequest } from '../lib/protocol.js'

const resolved = {
  provider: 'step',
  model: 'step-5',
  modelInfo: { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }] } },
  visionMode: 'auto',
}

test('converts Anthropic history, tool results, tools, and reasoning', async () => {
  const request = await toDshRequest({
    system: [{ type: 'text', text: 'system one' }, { type: 'text', text: 'system two' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: 'consider', signature: 'opaque' },
        { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } },
      ] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'contents' }] },
        { type: 'text', text: 'continue' },
      ] },
    ],
    tools: [{ name: 'read_file', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }],
    max_tokens: 32000,
    thinking: { type: 'enabled', budget_tokens: 12000 },
    output_config: { effort: 'medium' },
    stream: true,
  }, resolved)

  assert.equal(request.system, 'system one\n\nsystem two')
  assert.deepEqual(request.messages.map(message => message.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(request.messages[1].source.kind, 'model')
  assert.equal(request.messages[1].source.provider, 'step')
  assert.equal(request.messages[1].content[1].type, 'tool-call')
  assert.equal(request.messages[2].toolCallId, 'call_1')
  assert.equal(request.messages[2].content[0].text, 'contents')
  assert.equal(request.tools[0].name, 'read_file')
  assert.equal(request.reasoningEffort, 'medium')
  assert.equal(request.maxTokens, 32000)
  assert.ok(request.inputTokens > 0)
})

test('admits base64 images through the DSH attachment service', async () => {
  const ref = { attachmentId: 'image-1', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const request = await toDshRequest({
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } }] }],
  }, resolved, { saveImages: async inputs => {
    assert.equal(inputs[0].data.toString(), 'abc')
    return [ref]
  } })
  assert.deepEqual(request.messages[0].content[0], { type: 'image', attachment: ref })
})

test('emits ordered Anthropic SSE for text and tool calls', () => {
  const emitter = new AnthropicStreamEmitter('step-5', 10)
  const events = [
    ...emitter.start(),
    ...emitter.push({ type: 'block-start', index: 0, blockType: 'text' }),
    ...emitter.push({ type: 'text-delta', index: 0, text: 'hello' }),
    ...emitter.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'hello' } }),
    ...emitter.push({ type: 'block-start', index: 1, blockType: 'tool-call' }),
    ...emitter.push({ type: 'tool-call-delta', index: 1, id: 'call_1', name: 'read_file', argumentsDelta: '{"path":' }),
    ...emitter.push({ type: 'tool-call-delta', index: 1, argumentsDelta: '"a.txt"}' }),
    ...emitter.push({ type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } }),
    ...emitter.push({ type: 'usage', usage: { inputTokens: 11, outputTokens: 7 } }),
    ...emitter.push({ type: 'finish', reason: { kind: 'tool-calls' } }),
    ...emitter.finish(),
  ]
  assert.equal(events[0].event, 'message_start')
  assert.equal(events.at(-1).event, 'message_stop')
  assert.equal(events.find(event => event.event === 'content_block_start' && event.data.content_block.type === 'tool_use').data.content_block.id, 'call_1')
  assert.equal(events.find(event => event.event === 'message_delta').data.delta.stop_reason, 'tool_use')
  assert.equal(events.find(event => event.event === 'message_delta').data.usage.output_tokens, 7)
})

test('accumulates a non-streaming tool call completed without deltas', () => {
  const accumulator = new AnthropicAccumulator('step-5', 5)
  accumulator.push({ type: 'block-start', index: 0, blockType: 'tool-call' })
  accumulator.push({ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } })
  accumulator.push({ type: 'finish', reason: { kind: 'tool-calls' } })
  const message = accumulator.message()
  assert.equal(message.stop_reason, 'tool_use')
  assert.deepEqual(message.content[0], { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } })
})

test('estimates CJK input without undercounting it', () => {
  assert.ok(estimateInputTokens([{ role: 'user', content: '中文中文中文' }]) >= 3)
})
