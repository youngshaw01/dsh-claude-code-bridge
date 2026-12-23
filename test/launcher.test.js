import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../bin/dsh-claude.mjs', import.meta.url))

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [launcher, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout, stderr }))
  })
}

test('doctor validates the model and Claude executable from state', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-claude-launcher-'))
  const server = http.createServer((req, res) => {
    if (req.url !== '/health' || req.headers['x-api-key'] !== 'test-token') {
      res.writeHead(401)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, modelReady: true, provider: 'step', model: 'step-5' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const statePath = path.join(directory, 'runtime.json')
    const claudePath = path.join(directory, 'claude.js')
    await writeFile(claudePath, '// fake executable for doctor validation\n')
    await writeFile(statePath, JSON.stringify({ version: 1, token: 'test-token', baseURL: `http://127.0.0.1:${server.address().port}`, modelAlias: 'dsh', claudePath }))
    const result = await run(['--doctor', '--state', statePath], { CLAUDE_CODE_CLI_PATH: claudePath })
    assert.equal(result.code, 0, result.stderr)
    const output = JSON.parse(result.stdout)
    assert.equal(output.health.modelReady, true)
    assert.equal(output.provider, 'step')
    assert.equal(output.claudeCommand, process.execPath)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test('launcher rejects a non-loopback state URL', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'dsh-claude-launcher-'))
  try {
    const statePath = path.join(directory, 'runtime.json')
    await writeFile(statePath, JSON.stringify({ version: 1, token: 'test-token', baseURL: 'http://example.com', modelAlias: 'dsh' }))
    const result = await run(['--doctor', '--state', statePath])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /loopback/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
