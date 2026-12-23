const PREFIX = '/api/claude-code'

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

function writeEvent(res, event) {
  res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

function serveEvents(req, res, store, sessionId) {
  void (async () => {
    const snapshot = await store.snapshot(sessionId)
    if (res.destroyed) return
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.flushHeaders?.()
    const parsed = Number(req.headers['last-event-id'] || 0)
    const after = Number.isFinite(parsed) ? parsed : 0
    const listener = event => {
      if (event.type === 'closed') {
        res.write(`event: closed\ndata: ${JSON.stringify({ sessionId })}\n\n`)
        res.end()
        return
      }
      writeEvent(res, event)
    }
    const unsubscribe = await store.subscribeWithReplay(sessionId, after, listener)
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, 15000)
    heartbeat.unref?.()
    res.once('close', () => { clearInterval(heartbeat); unsubscribe() })
  })().catch(cause => { if (!res.headersSent) json(res, 500, { error: cause instanceof Error ? cause.message : String(cause) }) })
}

export function registerConversationRoutes(ctx, store, { startRun, reset, cancel, changes, authorize, models, setModel }) {
  const webServer = ctx.get('webServer')
  if (!webServer) return () => {}
  return webServer.register({
    kind: 'prefix',
    path: PREFIX,
    auth: 'required',
    async handler(req, res, peer) {
      if (peer?.principal.kind !== 'owner') {
        json(res, 403, { error: 'owner access required' })
        return
      }
      const pathname = new URL(req.url || '/', 'http://localhost').pathname
      if (pathname === '/api/claude-code/models') {
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
        json(res, 200, await models())
        return
      }
      const match = /^\/sessions\/([^/]+)(?:\/(events|messages|reset|cancel|changes|model))?$/.exec(pathname.slice(PREFIX.length))
      if (!match) {
        json(res, 404, { error: 'unknown route' })
        return
      }
      let sessionId
      try { sessionId = decodeURIComponent(match[1]) } catch {
        json(res, 400, { error: 'invalid session id' })
        return
      }
      const action = match[2]
      try { await authorize(sessionId, action || 'snapshot') } catch (cause) {
        json(res, cause?.statusCode || 403, { error: cause instanceof Error ? cause.message : String(cause) })
        return
      }
      if (!action) {
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
        json(res, 200, await store.snapshot(sessionId))
        return
      }
      if (action === 'events') {
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
        serveEvents(req, res, store, sessionId)
        return
      }
      if (action === 'changes') {
        if (req.method !== 'GET') { json(res, 405, { error: 'method not allowed' }); return }
        try { json(res, 200, await changes(sessionId)) } catch (cause) { json(res, 400, { error: cause instanceof Error ? cause.message : String(cause) }) }
        return
      }
      if (req.method !== 'POST') { json(res, 405, { error: 'method not allowed' }); return }
      try {
        if (action === 'reset') {
          await reset(sessionId)
          json(res, 200, { ok: true })
          return
        }
        if (action === 'cancel') {
          await cancel(sessionId)
          json(res, 200, { ok: true })
          return
        }
        if (action === 'model') {
          const body = await readJson(req)
          const provider = String(body.provider || '').trim()
          const model = String(body.model || '').trim()
          if (!provider || !model) { json(res, 400, { error: 'provider and model are required' }); return }
          await setModel(sessionId, { provider, model, reasoningEffort: body.reasoningEffort ? String(body.reasoningEffort) : undefined })
          json(res, 200, { ok: true })
          return
        }
        const body = await readJson(req, action === 'messages' ? 4 * 1024 * 1024 : 1024 * 1024)
        const prompt = String(body.prompt || '').trim()
        if (!prompt) { json(res, 400, { error: 'prompt is required' }); return }
        const permissionMode = body.permissionMode === 'dontAsk' ? 'dontAsk' : body.permissionMode === 'acceptEdits' ? 'acceptEdits' : undefined
        const runId = await startRun(sessionId, prompt, permissionMode)
        json(res, 202, { runId })
      } catch (cause) {
        json(res, cause?.statusCode || 400, { error: cause instanceof Error ? cause.message : String(cause) })
      }
    },
  })
}
