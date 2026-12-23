import test from 'node:test'
import assert from 'node:assert/strict'
import { createBridgeServer } from '../lib/server.js'

const token = 'test-token'

function fakeLlm() {
  return {
    async *stream(options) {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'hello ' }
      yield { type: 'text-delta', index: 0, text: 'DSH' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'hello DSH' } }
      yield { type: 'block-start', index: 1, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'read_file', argumentsDelta: '{"path":"a.txt"}' }
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}' } }
      yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    },
  }
}

async function withServer(run, options = {}) {
  const bridge = createBridgeServer({
    llm: fakeLlm(),
    resolveSelection: options.resolveSelection || (async () => ({ provider: 'step', model: 'step-5', modelInfo: {} })),
    onUsage: options.onUsage,
    token,
    modelAlias: 'dsh',
    requestTimeoutMs: 5000,
    maxRequestBodyBytes: 1024 * 1024,
  })
  const port = await bridge.start(0)
  try {
    await run(bridge.baseURL, bridge)
  } finally {
    await bridge.stop()
  }
}

test('requires the loopback token and rejects browser origins', async () => {
  await withServer(async baseURL => {
    const missing = await fetch(`${baseURL}/health`)
    assert.equal(missing.status, 401)
    assert.equal(missing.headers.get('access-control-allow-origin'), null)
    const origin = await fetch(`${baseURL}/health`, { headers: { 'x-api-key': token, origin: 'https://example.com' } })
    assert.equal(origin.status, 403)
    const ok = await fetch(`${baseURL}/health`, { headers: { 'x-api-key': token } })
    assert.equal(ok.status, 200)
    assert.equal((await ok.json()).ok, true)
  })
})

test('health fails when the DSH model is not ready', async () => {
  await withServer(async baseURL => {
    const response = await fetch(`${baseURL}/health`, { headers: { 'x-api-key': token } })
    assert.equal(response.status, 503)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.modelReady, false)
  }, { resolveSelection: async () => { throw new Error('model not configured') } })
})

test('passes the run selection header to the resolver', async () => {
  let seen
  await withServer(async baseURL => {
    const response = await fetch(`${baseURL}/health`, { headers: { 'x-api-key': token, 'x-dsh-claude-run': 'run-1' } })
    assert.equal(response.status, 200)
  }, { resolveSelection: async (_signal, req) => { seen = req.headers['x-dsh-claude-run']; return { provider: 'step', model: 'step-5', modelInfo: {} } } })
  assert.equal(seen, 'run-1')
})

test('serves models and token counting', async () => {
  await withServer(async baseURL => {
    const headers = { 'x-api-key': token, 'content-type': 'application/json' }
    const models = await fetch(`${baseURL}/v1/models`, { headers })
    assert.equal(models.status, 200)
    assert.equal((await models.json()).data[0].id, 'dsh')
    const count = await fetch(`${baseURL}/v1/messages/count_tokens`, { method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }) })
    assert.equal(count.status, 200)
    assert.ok((await count.json()).input_tokens > 0)
  })
})

test('streams Anthropic SSE from DSH chunks', async () => {
  let usage
  await withServer(async baseURL => {
    const response = await fetch(`${baseURL}/v1/messages?beta=true`, {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dsh', stream: true, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)
    const text = await response.text()
    assert.match(text, /event: message_start/)
    assert.match(text, /"text":"hello "/)
    assert.match(text, /"type":"tool_use"/)
    assert.match(text, /"stop_reason":"tool_use"/)
    assert.match(text, /event: message_stop/)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }, { onUsage: (_runId, value) => { usage = value } })
  assert.equal(usage.inputTokens, 12)
  assert.equal(usage.outputTokens, 8)
})

test('returns a non-streaming Anthropic message', async () => {
  await withServer(async baseURL => {
    const response = await fetch(`${baseURL}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': token, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'dsh', stream: false, max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }),
    })
    assert.equal(response.status, 200)
    const message = await response.json()
    assert.equal(message.stop_reason, 'tool_use')
    assert.deepEqual(message.content.at(-1), { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.txt' } })
  })
})
