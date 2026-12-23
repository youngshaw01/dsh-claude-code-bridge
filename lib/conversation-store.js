import { appendFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

export class ConversationEventStore {
  constructor(directory, { maxEvents = 5000, maxBytes = 8 * 1024 * 1024, maxDiskBytes = 32 * 1024 * 1024 } = {}) {
    this.directory = directory
    this.maxEvents = maxEvents
    this.maxBytes = maxBytes
    this.maxDiskBytes = maxDiskBytes
    this.states = new Map()
  }

  fileFor(sessionId) {
    const digest = createHash('sha256').update(String(sessionId)).digest('hex')
    return path.join(this.directory, `${digest}.jsonl`)
  }

  legacyFileFor(sessionId) {
    if (!/^[A-Za-z0-9_-]+$/u.test(String(sessionId))) return undefined
    return path.join(this.directory, `${sessionId}.jsonl`)
  }

  async ensureLoaded(sessionId) {
    const existing = this.states.get(sessionId)
    if (existing?.loaded) return existing
    if (existing?.loading) {
      await existing.loading
      return existing
    }
    const state = existing || {
      sessionId,
      events: [],
      bytes: 0,
      seq: 0,
      running: false,
      listeners: new Set(),
      writeChain: Promise.resolve(),
      headerWritten: false,
      degraded: false,
      loaded: false,
      loading: undefined,
      diskBytes: 0,
      truncated: false,
    }
    this.states.set(sessionId, state)
    state.loading = this.load(state)
    await state.loading
    state.loaded = true
    state.loading = undefined
    if (state.running && state.openRunId) {
      state.currentRunId = state.openRunId
      this.publish(state.openRunId, { type: 'run_end', status: 'interrupted', reason: 'host-restart' })
      state.currentRunId = undefined
      state.openRunId = undefined
    }
    return state
  }

  async load(state) {
    try {
      let raw
      let legacy
      try {
        raw = await readFile(this.fileFor(state.sessionId), 'utf8')
      } catch (cause) {
        legacy = this.legacyFileFor(state.sessionId)
        if (cause?.code !== 'ENOENT' || !legacy) throw cause
        raw = await readFile(legacy, 'utf8')
      }
      state.diskBytes = Buffer.byteLength(raw)
      const lines = raw.split('\n')
      if (raw && !raw.endsWith('\n') && lines.at(-1)?.trim()) state.truncated = true
      const records = []
      let headerRecord
      let expectedSeq = 1
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]
        if (!line.trim()) continue
        if (index === lines.length - 1 && !raw.endsWith('\n')) break
        const record = JSON.parse(line)
        if (record.kind === 'header') {
          if (record.v !== 1 || record.sessionId !== state.sessionId) throw new Error('conversation header mismatch')
          headerRecord = record
          state.headerWritten = true
          continue
        }
        if (record.v !== 1 || record.sessionId !== state.sessionId || record.seq !== expectedSeq) throw new Error('conversation sequence mismatch')
        expectedSeq++
        records.push(record)
      }
      if (legacy || (raw && !raw.endsWith('\n'))) {
        const normalized = [
          JSON.stringify(headerRecord || { v: 1, kind: 'header', sessionId: state.sessionId, createdAt: Date.now() }),
          ...records.map(record => JSON.stringify(record)),
        ].join('\n') + '\n'
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        const temporary = `${this.fileFor(state.sessionId)}.${process.pid}.tmp`
        try {
          await writeFile(temporary, normalized, { encoding: 'utf8', mode: 0o600 })
          await rename(temporary, this.fileFor(state.sessionId))
          state.diskBytes = Buffer.byteLength(normalized)
        } finally {
          await unlink(temporary).catch(() => {})
        }
      }
      for (const record of records) this.apply(state, record)
    } catch (cause) {
      if (cause?.code !== 'ENOENT') {
        state.degraded = true
        state.loadError = cause instanceof Error ? cause.message : String(cause)
      }
    }
  }

  apply(state, record) {
    state.events.push(record)
    state.seq = record.seq
    state.bytes += Buffer.byteLength(JSON.stringify(record))
    if (record.type === 'run_start') { state.running = true; state.openRunId = record.runId }
    if (record.type === 'run_end') { state.running = false; state.openRunId = undefined }
    while (state.events.length > this.maxEvents || state.bytes > this.maxBytes) {
      const removed = state.events.shift()
      state.bytes -= Buffer.byteLength(JSON.stringify(removed))
      state.truncated = true
    }
  }

  enqueue(state, record) {
    state.writeChain = state.writeChain.then(async () => {
      if (state.degraded) return
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      if (!state.headerWritten) {
        const header = `${JSON.stringify({ v: 1, kind: 'header', sessionId: state.sessionId, createdAt: Date.now() })}\n`
        if (state.diskBytes + Buffer.byteLength(header) > this.maxDiskBytes) throw new Error('conversation history disk limit reached')
        await appendFile(this.fileFor(state.sessionId), header, { encoding: 'utf8', mode: 0o600 })
        state.diskBytes += Buffer.byteLength(header)
        state.headerWritten = true
      }
      const line = `${JSON.stringify(record)}\n`
      if (state.diskBytes + Buffer.byteLength(line) > this.maxDiskBytes) throw new Error('conversation history disk limit reached')
      await appendFile(this.fileFor(state.sessionId), line, { encoding: 'utf8', mode: 0o600 })
      state.diskBytes += Buffer.byteLength(line)
    }).catch(cause => {
      state.degraded = true
      state.loadError = cause instanceof Error ? cause.message : String(cause)
    })
  }

  async startRun(sessionId, runId, meta = {}) {
    const state = await this.ensureLoaded(sessionId)
    if (state.running && state.currentRunId) {
      this.publish(state.currentRunId, { type: 'run_end', status: 'interrupted', reason: 'new-run' })
    }
    state.currentRunId = runId
    if (!meta.userPublished) this.publish(runId, { type: 'user', text: String(meta.task || '') })
    this.publish(runId, { type: 'run_start', task: String(meta.task || ''), source: meta.source || 'command', cwd: meta.cwd || null })
    return state
  }

  async publishQueuedUser(sessionId, runId, text) {
    const state = await this.ensureLoaded(sessionId)
    const record = { type: 'queued', text: String(text || ''), v: 1, sessionId, runId, seq: state.seq + 1, time: Date.now() }
    this.apply(state, record)
    this.enqueue(state, record)
    for (const listener of state.listeners) {
      try { listener(record) } catch {}
    }
    return record
  }

  publish(runId, event) {
    const state = [...this.states.values()].find(candidate => candidate.loaded && candidate.currentRunId === runId)
    if (!state) throw new Error(`unknown conversation run: ${runId}`)
    const record = { ...event, v: 1, sessionId: state.sessionId, runId, seq: state.seq + 1, time: Date.now() }
    this.apply(state, record)
    this.enqueue(state, record)
    for (const listener of state.listeners) {
      try { listener(record) } catch {}
    }
    return record
  }

  async finishRun(runId, status = 'success', reason, usage) {
    const state = [...this.states.values()].find(candidate => candidate.loaded && candidate.currentRunId === runId)
    if (!state) return
    this.publish(runId, { type: 'run_end', status, reason: reason || null, usage: usage || null })
    if (state.currentRunId === runId) state.currentRunId = undefined
    await this.flush(state.sessionId)
  }

  async snapshot(sessionId) {
    const state = await this.ensureLoaded(sessionId)
    return {
      sessionId,
      events: state.events,
      seq: state.seq,
      running: state.running,
      degraded: state.degraded,
      truncated: state.truncated,
      error: state.loadError || null,
    }
  }

  subscribe(sessionId, listener) {
    const state = this.states.get(sessionId)
    if (!state) return () => {}
    state.listeners.add(listener)
    return () => state.listeners.delete(listener)
  }

  async subscribeWithReplay(sessionId, after, listener) {
    const state = await this.ensureLoaded(sessionId)
    for (const event of state.events) if (event.seq > after) listener(event)
    const unsubscribe = this.subscribe(sessionId, listener)
    return unsubscribe
  }

  async flush(sessionId) {
    const state = this.states.get(sessionId)
    if (state) await state.writeChain
  }

  async dispose() {
    await Promise.all([...this.states.keys()].map(sessionId => this.flush(sessionId)))
    for (const state of this.states.values()) {
      for (const listener of state.listeners) {
        try { listener({ type: 'closed', seq: state.seq, time: Date.now() }) } catch {}
      }
      state.listeners.clear()
    }
    this.states.clear()
  }
}
