import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export class ClaudeSessionStore {
  constructor(directory) {
    this.directory = directory
  }

  fileFor(sessionId) {
    const digest = createHash('sha256').update(String(sessionId)).digest('hex')
    return path.join(this.directory, `${digest}.json`)
  }

  async get(sessionId) {
    if (!sessionId) return undefined
    try {
      const value = JSON.parse(await readFile(this.fileFor(sessionId), 'utf8'))
      if (typeof value.claudeSessionId !== 'string' || !value.claudeSessionId) return undefined
      return value
    } catch (cause) {
      if (cause?.code === 'ENOENT') return undefined
      return undefined
    }
  }

  async set(sessionId, record) {
    if (!sessionId) throw new Error('DSH Session id is required')
    if (typeof record.claudeSessionId !== 'string' || !record.claudeSessionId) throw new Error('Claude session id is required')
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const file = this.fileFor(sessionId)
    const temporary = `${file}.${process.pid}.tmp`
    const value = { ...record, updatedAt: Date.now() }
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
  }

  async delete(sessionId) {
    if (!sessionId) return
    try { await unlink(this.fileFor(sessionId)) } catch (cause) { if (cause?.code !== 'ENOENT') throw cause }
  }
}
