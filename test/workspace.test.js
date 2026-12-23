import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { workspaceDirectory } from '../lib/workspace.js'

test('allows directories inside the Session workspace', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-workspace-'))
  try {
    const inside = path.join(root, 'nested')
    await mkdir(inside)
    assert.equal(await workspaceDirectory(inside, root), inside)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('rejects directories outside the Session workspace', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-workspace-'))
  try {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'dsh-outside-'))
    try {
      await assert.rejects(workspaceDirectory(outside, root), /inside the current DSH Session/)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
