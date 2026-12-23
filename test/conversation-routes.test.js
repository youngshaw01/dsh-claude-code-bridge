import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ConversationEventStore } from '../lib/conversation-store.js'
import { registerConversationRoutes } from '../lib/conversation-routes.js'

test('serves conversation snapshots and accepts web messages', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-routes-'))
  const store = new ConversationEventStore(directory)
  let route
  const starts = []
  registerConversationRoutes({
    get(name) {
      if (name !== 'webServer') return undefined
      return { register(value) { route = value; return () => {} } }
    },
  }, store, {
    async startRun(sessionId, prompt) { starts.push({ sessionId, prompt }); return { runId: 'r1', queued: prompt === 'queued' } },
    async reset() {},
    async cancel() {},
    async changes(sessionId) { return { sessionId, branch: 'main', files: [], diff: '', stagedDiff: '' } },
    async authorize() {},
    async models() { return { groups: [] } },
    async setModel() { return { ok: true } },
  })
  const server = http.createServer((req, res) => route.handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/claude-code/sessions/s1`
    const snapshot = await fetch(base)
    assert.equal(snapshot.status, 200)
    assert.equal((await snapshot.json()).sessionId, 's1')
    const message = await fetch(`${base}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'hello' }) })
    assert.equal(message.status, 202)
    assert.equal((await message.json()).runId, 'r1')
    assert.deepEqual(starts, [{ sessionId: 's1', prompt: 'hello' }])
    const queued = await fetch(`${base}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'queued' }) })
    assert.equal((await queued.json()).queued, true)
    const changes = await fetch(`${base}/changes`)
    assert.equal(changes.status, 200)
    assert.equal((await changes.json()).branch, 'main')
    const cancel = await fetch(`${base}/cancel`, { method: 'POST' })
    assert.equal(cancel.status, 200)
    const model = await fetch(`${base}/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'step', model: 'step-5' }) })
    assert.equal(model.status, 200)
    const models = await fetch('http://127.0.0.1:' + server.address().port + '/api/claude-code/models')
    assert.equal(models.status, 200)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await store.dispose()
    await rm(directory, { recursive: true, force: true })
  }
})
