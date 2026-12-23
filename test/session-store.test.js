import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ClaudeSessionStore } from '../lib/session-store.js'

test('persists isolated Claude session mappings', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-claude-sessions-'))
  try {
    const store = new ClaudeSessionStore(directory)
    await store.set('dsh-a', { claudeSessionId: 'claude-a', cwd: 'D:\\repo' })
    await store.set('dsh-b', { claudeSessionId: 'claude-b', cwd: 'D:\\repo' })
    const reopened = new ClaudeSessionStore(directory)
    assert.equal((await reopened.get('dsh-a')).claudeSessionId, 'claude-a')
    assert.equal((await reopened.get('dsh-b')).claudeSessionId, 'claude-b')
    await reopened.delete('dsh-a')
    assert.equal(await reopened.get('dsh-a'), undefined)
    assert.equal((await reopened.get('dsh-b')).claudeSessionId, 'claude-b')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
