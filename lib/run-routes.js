const PREFIX = '/api/claude-code/runs'

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

function writeEvent(res, event) {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

function serveEvents(req, res, store, runId) {
  const run = store.get(runId)
  if (!run) {
    json(res, 404, { error: 'unknown run' })
    return
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.flushHeaders?.()
  const parsedAfter = Number(req.headers['last-event-id'] || 0)
  const after = Number.isFinite(parsedAfter) ? parsedAfter : 0
  for (const event of run.events) if (event.seq > after) writeEvent(res, event)
  if (run.truncated && after > 0 && run.events[0]?.seq > after + 1) {
    res.write(`event: reset\ndata: ${JSON.stringify({ runId, events: run.events, done: run.done, truncated: true })}\n\n`)
  }
  if (run.done) {
    res.write(`event: done\ndata: ${JSON.stringify({ runId, seq: run.seq })}\n\n`)
    res.end()
    return
  }
  const unsubscribe = store.subscribe(runId, event => {
    if (event.type === 'done') {
      res.write(`event: done\ndata: ${JSON.stringify({ runId, seq: run.seq })}\n\n`)
      res.end()
      return
    }
    writeEvent(res, event)
  })
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n')
  }, 15000)
  heartbeat.unref?.()
  res.once('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
}

export function registerRunRoutes(ctx, store) {
  const webServer = ctx.get('webServer')
  if (!webServer) return () => {}
  return webServer.register({
    kind: 'prefix',
    path: PREFIX,
    auth: 'required',
    handler(req, res, peer) {
      if (peer?.principal.kind !== 'owner') {
        json(res, 403, { error: 'owner access required' })
        return
      }
      const pathname = new URL(req.url || '/', 'http://localhost').pathname
      const match = /^\/([^/]+)(\/events)?$/.exec(pathname.slice(PREFIX.length))
      if (!match) {
        json(res, 404, { error: 'unknown route' })
        return
      }
      let runId
      try { runId = decodeURIComponent(match[1]) } catch {
        json(res, 400, { error: 'invalid run id' })
        return
      }
      if (match[2]) {
        if (req.method !== 'GET') {
          json(res, 405, { error: 'method not allowed' })
          return
        }
        serveEvents(req, res, store, runId)
        return
      }
      if (req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      const snapshot = store.get(runId)
      if (!snapshot) {
        json(res, 404, { error: 'unknown run' })
        return
      }
      json(res, 200, snapshot)
    },
  })
}
