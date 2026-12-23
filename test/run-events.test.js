import test from 'node:test'
import assert from 'node:assert/strict'
import { RunEventStore } from '../lib/run-events.js'

test('stores ordered events and replays them to subscribers', () => {
  const store = new RunEventStore()
  store.create('run-1', { task: 'hello' })
  const seen = []
  const unsubscribe = store.subscribe('run-1', event => seen.push(event))
  const first = store.publish('run-1', { type: 'init', model: 'dsh' })
  const second = store.publish('run-1', { type: 'assistant', text: 'hi' })
  assert.equal(first.seq, 1)
  assert.equal(second.seq, 2)
  assert.equal(seen.length, 2)
  assert.deepEqual(store.get('run-1').events.map(event => event.seq), [1, 2])
  store.finish('run-1')
  assert.equal(store.get('run-1').done, true)
  unsubscribe()
  store.dispose()
})

test('bounds retained event history', () => {
  const store = new RunEventStore({ maxEvents: 2, maxBytes: 1024 })
  store.create('run-1')
  store.publish('run-1', { type: 'assistant', text: 'one' })
  store.publish('run-1', { type: 'assistant', text: 'two' })
  store.publish('run-1', { type: 'assistant', text: 'three' })
  const snapshot = store.get('run-1')
  assert.equal(snapshot.events.length, 2)
  assert.equal(snapshot.truncated, true)
  store.dispose()
})

test('dispose notifies active subscribers', () => {
  const store = new RunEventStore()
  store.create('run-1')
  const seen = []
  store.subscribe('run-1', event => seen.push(event))
  store.dispose()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].type, 'done')
  assert.equal(seen[0].reason, 'disposed')
})
