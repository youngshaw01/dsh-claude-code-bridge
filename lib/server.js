import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { AnthropicAccumulator, AnthropicStreamEmitter, estimateInputTokens, toDshRequest } from './protocol.js'

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function error(res, status, type, message) {
  json(res, status, { type: 'error', error: { type, message } })
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body is too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch (cause) {
        reject(new Error('request body must be valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

function writeEvents(res, events) {
  for (const event of events) res.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`)
}

function safeMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause || 'Unknown error')
}

export function createBridgeServer({ llm, attachments, resolveSelection, token, modelAlias, requestTimeoutMs, maxRequestBodyBytes, logger, onUsage }) {
  const controllers = new Set()
  const tokenBuffer = Buffer.from(token)
  const server = http.createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '').toLowerCase()
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) {
        error(res, 403, 'forbidden_error', 'only loopback hosts are allowed')
        return
      }
      if (req.headers.origin) {
        error(res, 403, 'forbidden_error', 'browser origins are not allowed')
        return
      }
      const authorization = String(req.headers.authorization || '')
      const provided = String(req.headers['x-api-key'] || (authorization.startsWith('Bearer ') ? authorization.slice(7) : ''))
      const providedBuffer = Buffer.from(provided)
      if (providedBuffer.length !== tokenBuffer.length || !timingSafeEqual(providedBuffer, tokenBuffer)) {
        error(res, 401, 'authentication_error', 'invalid bridge token')
        return
      }
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
      if (req.method === 'GET' && pathname === '/health') {
        try {
          const resolved = await resolveSelection(AbortSignal.timeout(5000), req)
          json(res, 200, {
            ok: true,
            modelReady: true,
            modelAlias,
            provider: resolved.provider,
            model: resolved.model,
            pid: process.pid,
            uptimeSeconds: Math.round(process.uptime()),
          })
        } catch (cause) {
          json(res, 503, { ok: false, modelReady: false, modelAlias, error: safeMessage(cause) })
        }
        return
      }
      if (req.method === 'GET' && pathname === '/v1/models') {
        json(res, 200, {
          data: [{ id: modelAlias, type: 'model', display_name: `DSH ${modelAlias}`, created_at: new Date(0).toISOString() }],
          has_more: false,
          first_id: modelAlias,
          last_id: modelAlias,
        })
        return
      }
      if (req.method !== 'POST' || (pathname !== '/v1/messages' && pathname !== '/v1/messages/count_tokens')) {
        error(res, 404, 'not_found_error', 'unknown bridge endpoint')
        return
      }
      const body = await readBody(req, maxRequestBodyBytes)
      if (pathname === '/v1/messages/count_tokens') {
        json(res, 200, { input_tokens: estimateInputTokens(body.messages, body.system, body.tools) })
        return
      }

      const controller = new AbortController()
      controllers.add(controller)
      const timer = setTimeout(() => controller.abort(new Error('DSH request timed out')), requestTimeoutMs)
      const abort = () => controller.abort(new Error('client disconnected'))
      req.once('aborted', abort)
      res.once('close', abort)
      try {
        let resolved
        try {
          resolved = await resolveSelection(controller.signal, req)
        } catch (cause) {
          error(res, 503, 'service_unavailable_error', safeMessage(cause))
          return
        }
        let request
        try {
          request = await toDshRequest(body, resolved, attachments)
        } catch (cause) {
          error(res, 400, 'invalid_request_error', safeMessage(cause))
          return
        }
        const options = {
          provider: resolved.provider,
          model: resolved.model,
          messages: request.messages,
          signal: controller.signal,
        }
        if (request.system) options.system = request.system
        if (request.tools) options.tools = request.tools
        if (request.maxTokens) options.maxTokens = request.maxTokens
        if (request.reasoningEffort) options.reasoningEffort = request.reasoningEffort
        if (request.temperature !== undefined) options.temperature = request.temperature

        if (!body.stream) {
          const accumulator = new AnthropicAccumulator(resolved.model, request.inputTokens)
          let usage
          for await (const chunk of llm.stream(options)) {
            accumulator.push(chunk)
            if (chunk.type === 'usage') { usage = chunk.usage; onUsage?.(String(req.headers['x-dsh-claude-run'] || ''), usage) }
          }
          json(res, 200, accumulator.message())
          return
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        const emitter = new AnthropicStreamEmitter(resolved.model, request.inputTokens)
        writeEvents(res, emitter.start())
        let usage
        for await (const chunk of llm.stream(options)) {
          writeEvents(res, emitter.push(chunk))
          if (chunk.type === 'usage') { usage = chunk.usage; onUsage?.(String(req.headers['x-dsh-claude-run'] || ''), usage) }
        }
        writeEvents(res, emitter.finish())
        res.end()
      } catch (cause) {
        if (res.headersSent) {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: safeMessage(cause) } })}\n\n`)
            res.end()
          }
        } else {
          const timedOut = controller.signal.aborted && /timed out/i.test(safeMessage(cause))
          error(res, timedOut ? 504 : 502, timedOut ? 'timeout_error' : 'api_error', safeMessage(cause))
        }
      } finally {
        clearTimeout(timer)
        controllers.delete(controller)
        req.removeListener('aborted', abort)
        res.removeListener('close', abort)
      }
    } catch (cause) {
      if (!res.headersSent) error(res, 500, 'api_error', safeMessage(cause))
      else if (!res.writableEnded && !res.destroyed) res.end()
    }
  })

  return {
    async start(port = 0) {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      return server.address().port
    },
    get port() { return server.address()?.port },
    get baseURL() { return server.address() ? `http://127.0.0.1:${server.address().port}` : '' },
    async stop() {
      for (const controller of controllers) controller.abort(new Error('bridge stopped'))
      await new Promise(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
      logger?.info?.('[claude-code-bridge] stopped')
    },
  }
}
