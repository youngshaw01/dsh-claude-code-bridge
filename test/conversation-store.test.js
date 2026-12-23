import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ConversationEventStore } from '../lib/conversation-store.js'

test('persists and reloads a continuous Claude conversation', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    await store.startRun('s1', 'r1', { task: 'hello', source: 'web' })
    store.publish('r1', { type: 'assistant', text: 'hi' })
    await store.finishRun('r1', 'success', undefined, { inputTokens: 12, outputTokens: 8 })
    const reopened = new ConversationEventStore(directory)
    const snapshot = await reopened.snapshot('s1')
    assert.equal(snapshot.running, false)
    assert.deepEqual(snapshot.events.map(event => event.type), ['user', 'run_start', 'assistant', 'run_end'])
    assert.equal(snapshot.events[0].text, 'hello')
    assert.equal(snapshot.seq, 4)
    assert.equal(snapshot.events.at(-1).usage.inputTokens, 12)
    await reopened.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('closes an interrupted previous run when a new run starts', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    await store.startRun('s1', 'r1', { task: 'first' })
    await store.startRun('s1', 'r2', { task: 'second' })
    const snapshot = await store.snapshot('s1')
    assert.equal(snapshot.events[2].type, 'run_end')
    assert.equal(snapshot.events[2].status, 'interrupted')
    assert.equal(snapshot.events[3].type, 'user')
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('coalesces concurrent loads and subscribes without a replay gap', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    await store.startRun('s1', 'r1', { task: 'hello' })
    const [first, second] = await Promise.all([store.snapshot('s1'), store.snapshot('s1')])
    assert.equal(first.seq, second.seq)
    assert.equal(first.events.length, 2)
    const seen = []
    const unsubscribe = await store.subscribeWithReplay('s1', 0, event => seen.push(event))
    store.publish('r1', { type: 'assistant', text: 'hi' })
    assert.deepEqual(seen.map(event => event.type), ['user', 'run_start', 'assistant'])
    unsubscribe()
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('marks an unclosed run interrupted after reload', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    const file = store.fileFor('s1')
    await writeFile(file, [
      JSON.stringify({ v: 1, kind: 'header', sessionId: 's1', createdAt: Date.now() }),
      JSON.stringify({ v: 1, sessionId: 's1', runId: 'r1', seq: 1, time: Date.now(), type: 'run_start', task: 'hello' }),
      '',
    ].join('\n'))
    const snapshot = await store.snapshot('s1')
    assert.equal(snapshot.running, false)
    assert.equal(snapshot.events.at(-1).type, 'run_end')
    assert.equal(snapshot.events.at(-1).status, 'interrupted')
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('migrates legacy session-id JSONL files safely', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    const legacy = store.legacyFileFor('session-1')
    await writeFile(legacy, [
      JSON.stringify({ v: 1, kind: 'header', sessionId: 'session-1', createdAt: Date.now() }),
      JSON.stringify({ v: 1, sessionId: 'session-1', runId: 'r1', seq: 1, time: Date.now(), type: 'user', text: 'legacy' }),
      '',
    ].join('\n'))
    const snapshot = await store.snapshot('session-1')
    assert.equal(snapshot.events[0].text, 'legacy')
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('normalizes a torn legacy tail before migration', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    const legacy = store.legacyFileFor('session-1')
    await writeFile(legacy, [
      JSON.stringify({ v: 1, kind: 'header', sessionId: 'session-1', createdAt: Date.now() }),
      JSON.stringify({ v: 1, sessionId: 'session-1', runId: 'r1', seq: 1, time: Date.now(), type: 'user', text: 'kept' }),
      '{"v":1,"sessionId":"session-1"',
    ].join('\n'))
    const snapshot = await store.snapshot('session-1')
    assert.equal(snapshot.events.length, 1)
    const migrated = await readFile(store.fileFor('session-1'), 'utf8')
    assert.ok(migrated.endsWith('\n'))
    const lines = migrated.trimEnd().split('\n')
    assert.equal(lines.length, 2)
    assert.equal(JSON.parse(lines[1]).text, 'kept')
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('records queued follow-up messages without starting a run', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-conversation-'))
  try {
    const store = new ConversationEventStore(directory)
    await store.publishQueuedUser('s1', 'r2', 'follow up')
    const snapshot = await store.snapshot('s1')
    assert.equal(snapshot.running, false)
    assert.equal(snapshot.events[0].type, 'queued')
    assert.equal(snapshot.events[0].text, 'follow up')
    await store.dispose()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
