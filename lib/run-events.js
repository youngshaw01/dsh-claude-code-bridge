export class RunEventStore {
  constructor({ maxEvents = 5000, maxBytes = 8 * 1024 * 1024, retentionMs = 30 * 60 * 1000 } = {}) {
    this.maxEvents = maxEvents
    this.maxBytes = maxBytes
    this.retentionMs = retentionMs
    this.runs = new Map()
  }

  create(runId, meta = {}) {
    const existing = this.runs.get(runId)
    if (existing) return existing
    const run = {
      runId,
      meta,
      events: [],
      bytes: 0,
      seq: 0,
      done: false,
      truncated: false,
      listeners: new Set(),
      timer: undefined,
    }
    this.runs.set(runId, run)
    return run
  }

  publish(runId, event) {
    const run = this.runs.get(runId)
    if (!run) throw new Error(`unknown Claude Code run: ${runId}`)
    const record = {
      seq: ++run.seq,
      time: Date.now(),
      ...event,
    }
    const size = Buffer.byteLength(JSON.stringify(record))
    run.events.push(record)
    run.bytes += size
    while (run.events.length > this.maxEvents || run.bytes > this.maxBytes) {
      const removed = run.events.shift()
      run.bytes -= Buffer.byteLength(JSON.stringify(removed))
      run.truncated = true
    }
    for (const listener of run.listeners) {
      try { listener(record) } catch {}
    }
    return record
  }

  finish(runId) {
    const run = this.runs.get(runId)
    if (!run || run.done) return
    run.done = true
    for (const listener of run.listeners) {
      try { listener({ type: 'done', seq: run.seq, time: Date.now() }) } catch {}
    }
    clearTimeout(run.timer)
    run.timer = setTimeout(() => this.runs.delete(runId), this.retentionMs)
    run.timer.unref?.()
  }

  get(runId) {
    const run = this.runs.get(runId)
    if (!run) return undefined
    return {
      runId: run.runId,
      meta: run.meta,
      events: run.events,
      seq: run.seq,
      done: run.done,
      truncated: run.truncated,
    }
  }

  subscribe(runId, listener) {
    const run = this.runs.get(runId)
    if (!run) return () => {}
    run.listeners.add(listener)
    return () => run.listeners.delete(listener)
  }

  dispose() {
    for (const run of this.runs.values()) {
      clearTimeout(run.timer)
      for (const listener of run.listeners) {
        try { listener({ type: 'done', seq: run.seq, time: Date.now(), reason: 'disposed' }) } catch {}
      }
      run.listeners.clear()
    }
    this.runs.clear()
  }
}
