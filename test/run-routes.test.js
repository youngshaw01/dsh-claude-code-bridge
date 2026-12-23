import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { RunEventStore } from '../lib/run-events.js'
import { registerRunRoutes } from '../lib/run-routes.js'

async function withRoute(run) {
  const store = new RunEventStore()
  let route
  registerRunRoutes({
    get(name) {
      if (name !== 'webServer') return undefined
      return { register(value) { route = value; return () => {} } }
    },
  }, store)
  const server = http.createServer((req, res) => route.handler(req, res, { principal: { kind: 'owner' } }))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    await run(store, `http://127.0.0.1:${server.address().port}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
    store.dispose()
  }
}

test('serves run snapshots and SSE replay', async () => {
  await withRoute(async (store, baseURL) => {
    store.create('run-1', { task: 'hello' })
    store.publish('run-1', { type: 'init', model: 'dsh' })
    store.publish('run-1', { type: 'assistant', text: 'hello' })
    store.finish('run-1')
    const snapshot = await fetch(`${baseURL}/api/claude-code/runs/run-1`)
    assert.equal(snapshot.status, 200)
    assert.equal((await snapshot.json()).events.length, 2)
    const events = await fetch(`${baseURL}/api/claude-code/runs/run-1/events`)
    assert.equal(events.status, 200)
    const text = await events.text()
    assert.match(text, /event: init/)
    assert.match(text, /event: assistant/)
    assert.match(text, /event: done/)
  })
})

test('rejects unknown runs', async () => {
  await withRoute(async (_store, baseURL) => {
    const response = await fetch(`${baseURL}/api/claude-code/runs/missing`)
    assert.equal(response.status, 404)
  })
})
