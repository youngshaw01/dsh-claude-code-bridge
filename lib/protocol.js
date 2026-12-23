import { randomUUID } from 'node:crypto'

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g

export function estimateTextTokens(text) {
  const value = String(text ?? '')
  if (!value) return 0
  const cjk = (value.match(CJK) || []).length
  return Math.ceil(cjk * 1.1 + (value.length - cjk) / 3.6)
}

export function estimateInputTokens(messages, system = '', tools = []) {
  return Math.max(1, estimateTextTokens(JSON.stringify(messages || [])) + estimateTextTokens(system) + estimateTextTokens(JSON.stringify(tools || [])))
}

function messageId() {
  return `msg_${randomUUID().replaceAll('-', '')}`
}

function systemText(system) {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  return system
    .filter(block => block && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n\n')
}

function textBlock(text) {
  return { type: 'text', text: String(text ?? '') }
}

async function imageBlock(source, attachments, visionMode) {
  const mediaType = String(source?.media_type || source?.mediaType || 'image/png')
  if (visionMode === 'text_only') {
    return textBlock(`[Image omitted: ${mediaType}. Describe the image in text or provide a file path.]`)
  }
  if (source?.type !== 'base64' || typeof source.data !== 'string' || !source.data) {
    return textBlock(`[Image omitted: only inline base64 images are supported (${mediaType}).]`)
  }
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mediaType)) {
    return textBlock(`[Image omitted: unsupported media type ${mediaType}.]`)
  }
  if (!attachments || typeof attachments.saveImages !== 'function') {
    return textBlock(`[Image omitted: this DSH profile has no attachment service (${mediaType}).]`)
  }
  try {
    const data = Buffer.from(source.data, 'base64')
    if (!data.length) throw new Error('empty image')
    const [ref] = await attachments.saveImages([{ data, mediaType, name: 'claude-code-image' }])
    if (!ref?.attachmentId) throw new Error('image was not admitted')
    return { type: 'image', attachment: ref }
  } catch {
    return textBlock(`[Image omitted: DSH could not admit the ${mediaType} image.]`)
  }
}

async function contentBlocks(content, resolved, attachments, { toolResult = false } = {}) {
  if (typeof content === 'string') return [textBlock(content)]
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' || typeof block.text === 'string') {
      blocks.push(textBlock(block.text))
    } else if (block.type === 'image') {
      blocks.push(await imageBlock(block.source, attachments, resolved.visionMode))
    } else if (block.type === 'thinking' && !toolResult) {
      blocks.push({ type: 'reasoning', text: String(block.thinking || '') })
    } else if (block.type === 'redacted_thinking' && !toolResult) {
      blocks.push({ type: 'reasoning', text: '[redacted thinking]' })
    } else if (block.type === 'tool_use' && !toolResult) {
      blocks.push({
        type: 'tool-call',
        id: String(block.id || randomUUID()),
        name: String(block.name || 'tool'),
        arguments: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
      })
    } else if (block.type === 'document') {
      const name = block.title || block.name || 'document'
      blocks.push(textBlock(`[Document omitted: ${name}. Provide its text or a local file path instead.]`))
    } else if (toolResult && typeof block.text === 'string') {
      blocks.push(textBlock(block.text))
    }
  }
  return blocks
}

function selectReasoningEffort(body, resolved) {
  if (resolved.reasoningEffort) return resolved.reasoningEffort
  const efforts = resolved.modelInfo?.reasoning?.efforts
  if (!Array.isArray(efforts) || !efforts.length) return undefined
  const supported = new Set(efforts.map(effort => effort.id))
  const requested = body.output_config?.effort || body.effort
  if (typeof requested === 'string' && supported.has(requested)) return requested
  if (body.thinking?.type === 'disabled') return supported.has('off') ? 'off' : undefined
  if (body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive') {
    const budget = Number(body.thinking.budget_tokens || 0)
    const candidate = budget >= 16000 ? 'high' : budget >= 8000 ? 'medium' : 'low'
    if (supported.has(candidate)) return candidate
    const fallback = efforts.at(-1)?.id
    return fallback === 'off' ? undefined : fallback
  }
  return undefined
}

export async function toDshRequest(body, resolved, attachments) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
    throw new Error('messages must be an array')
  }
  const system = systemText(body.system)
  const messages = []
  for (const message of body.messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant')) continue
    const role = message.role
    const parts = []
    const toolMessages = []
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'tool_result' && role === 'user') {
          const callId = String(block.tool_use_id || '')
          if (!callId) continue
          let output = await contentBlocks(block.content, resolved, attachments, { toolResult: true })
          if (!output.length) output = [textBlock('(no output)')]
          else if (output.every(item => item.type === 'text' && !item.text.trim())) output = [textBlock('(no output)')]
          toolMessages.push({
            id: messageId(),
            role: 'tool',
            toolCallId: callId,
            source: { kind: 'tool', callId },
            content: output,
            isError: Boolean(block.is_error),
          })
        } else {
          parts.push(...await contentBlocks([block], resolved, attachments))
        }
      }
    } else {
      parts.push(...await contentBlocks(message.content, resolved, attachments))
    }
    if (toolMessages.length) messages.push(...toolMessages)
    if (!parts.length) {
      if (toolMessages.length) continue
      parts.push(textBlock(''))
    }
    messages.push({
      id: messageId(),
      role,
      content: parts,
      source: role === 'assistant'
        ? { kind: 'model', provider: resolved.provider, model: resolved.model }
        : { kind: 'user' },
    })
  }

  const tools = (Array.isArray(body.tools) ? body.tools : [])
    .filter(tool => tool && typeof tool.name === 'string' && tool.name)
    .map(tool => ({
      name: tool.name,
      description: String(tool.description || ''),
      parameters: tool.input_schema && typeof tool.input_schema === 'object'
        ? tool.input_schema
        : { type: 'object', properties: {} },
    }))

  let maxTokens = resolved.maxTokens ?? (Number.isFinite(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : undefined)
  if (resolved.maxTokens === undefined && maxTokens && resolved.modelInfo?.defaultMaxTokens) {
    maxTokens = Math.min(maxTokens, resolved.modelInfo.defaultMaxTokens)
  }
  const request = {
    provider: resolved.provider,
    model: resolved.model,
    messages,
    inputTokens: estimateInputTokens(messages, system, tools),
  }
  if (system) request.system = system
  if (tools.length) request.tools = tools
  if (maxTokens) request.maxTokens = maxTokens
  if (Number.isFinite(body.temperature)) request.temperature = body.temperature
  const reasoningEffort = selectReasoningEffort(body, resolved)
  if (reasoningEffort) request.reasoningEffort = reasoningEffort
  return request
}

function startEvent(index, contentBlock) {
  return { event: 'content_block_start', data: { type: 'content_block_start', index, content_block: contentBlock } }
}

function deltaEvent(index, delta) {
  return { event: 'content_block_delta', data: { type: 'content_block_delta', index, delta } }
}

function stopEvent(index) {
  return { event: 'content_block_stop', data: { type: 'content_block_stop', index } }
}

export class AnthropicStreamEmitter {
  constructor(model, inputTokens) {
    this.model = model
    this.inputTokens = inputTokens
    this.outputTokens = 0
    this.id = `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.nextIndex = 0
    this.blocks = new Map()
    this.sawTool = false
    this.finishKind = 'stop'
    this.failure = undefined
  }

  start() {
    return [{
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: this.id,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: this.inputTokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        },
      },
    }]
  }

  blockFor(chunk, type) {
    let block = this.blocks.get(chunk.index)
    if (!block) {
      block = { index: this.nextIndex++, type, started: false, closed: false, sentArguments: false }
      this.blocks.set(chunk.index, block)
    }
    return block
  }

  open(block, chunk = {}) {
    if (block.started || block.closed) return []
    block.started = true
    if (block.type === 'tool-call') {
      block.id = String(chunk.id || block.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 12)}`)
      block.name = String(chunk.name || block.name || 'tool')
      this.sawTool = true
      return [startEvent(block.index, { type: 'tool_use', id: block.id, name: block.name, input: {} })]
    }
    if (block.type === 'reasoning') {
      return [startEvent(block.index, { type: 'thinking', thinking: '', signature: '' })]
    }
    return [startEvent(block.index, { type: 'text', text: '' })]
  }

  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return []
    const out = []
    switch (chunk.type) {
      case 'block-start': {
        if (!['text', 'reasoning', 'tool-call'].includes(chunk.blockType)) break
        const block = this.blockFor(chunk, chunk.blockType)
        if (block.type === 'text' || block.type === 'reasoning') out.push(...this.open(block))
        break
      }
      case 'text-delta': {
        if (typeof chunk.text !== 'string' || !chunk.text) break
        const block = this.blockFor(chunk, 'text')
        out.push(...this.open(block))
        out.push(deltaEvent(block.index, { type: 'text_delta', text: chunk.text }))
        break
      }
      case 'reasoning-delta': {
        if (typeof chunk.text !== 'string' || !chunk.text) break
        const block = this.blockFor(chunk, 'reasoning')
        out.push(...this.open(block))
        out.push(deltaEvent(block.index, { type: 'thinking_delta', thinking: chunk.text }))
        break
      }
      case 'tool-call-delta': {
        const block = this.blockFor(chunk, 'tool-call')
        out.push(...this.open(block, chunk))
        if (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta) {
          block.sentArguments = true
          out.push(deltaEvent(block.index, { type: 'input_json_delta', partial_json: chunk.argumentsDelta }))
        }
        break
      }
      case 'block-end': {
        const block = this.blocks.get(chunk.index)
        if (!block || block.closed) break
        const complete = chunk.block
        if (!block.started && (block.type === 'text' || block.type === 'reasoning')) out.push(...this.open(block))
        if (block.type === 'tool-call') {
          out.push(...this.open(block, complete || {}))
          if (!block.sentArguments && typeof complete?.arguments === 'string' && complete.arguments) {
            block.sentArguments = true
            out.push(deltaEvent(block.index, { type: 'input_json_delta', partial_json: complete.arguments }))
          }
        }
        out.push(stopEvent(block.index))
        block.closed = true
        break
      }
      case 'usage': {
        if (Number.isFinite(chunk.usage?.inputTokens)) this.inputTokens = chunk.usage.inputTokens
        if (Number.isFinite(chunk.usage?.outputTokens)) this.outputTokens = chunk.usage.outputTokens
        break
      }
      case 'finish': {
        this.finishKind = chunk.reason?.kind || 'stop'
        this.failure = chunk.reason?.failure
        break
      }
    }
    return out
  }

  finish() {
    if (this.failure) {
      return [{
        event: 'error',
        data: { type: 'error', error: { type: 'api_error', message: this.failure.message || this.failure.code || 'DSH model request failed' } },
      }]
    }
    const out = []
    for (const block of this.blocks.values()) {
      if (!block.closed) {
        out.push(stopEvent(block.index))
        block.closed = true
      }
    }
    const stopReason = this.sawTool || this.finishKind === 'tool-calls'
      ? 'tool_use'
      : this.finishKind === 'max-tokens' ? 'max_tokens' : 'end_turn'
    out.push({
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: this.outputTokens } },
    })
    out.push({ event: 'message_stop', data: { type: 'message_stop' } })
    return out
  }
}

export class AnthropicAccumulator {
  constructor(model, inputTokens) {
    this.model = model
    this.inputTokens = inputTokens
    this.outputTokens = 0
    this.id = `msg_${randomUUID().replaceAll('-', '').slice(0, 24)}`
    this.blocks = new Map()
    this.finishKind = 'stop'
    this.failure = undefined
  }

  push(chunk) {
    if (!chunk || typeof chunk !== 'object') return
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      const type = chunk.type === 'text-delta' ? 'text' : 'thinking'
      let block = this.blocks.get(chunk.index)
      if (!block) {
        block = { type, text: '' }
        this.blocks.set(chunk.index, block)
      }
      block.text += String(chunk.text || '')
    } else if (chunk.type === 'tool-call-delta') {
      let block = this.blocks.get(chunk.index)
      if (!block) {
        block = { type: 'tool_use', id: String(chunk.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 12)}`), name: String(chunk.name || 'tool'), arguments: '' }
        this.blocks.set(chunk.index, block)
      }
      block.arguments += String(chunk.argumentsDelta || '')
    } else if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      let block = this.blocks.get(chunk.index)
      if (!block) {
        block = { type: 'tool_use', id: String(chunk.block.id || `toolu_${randomUUID().replaceAll('-', '').slice(0, 12)}`), name: String(chunk.block.name || 'tool'), arguments: '' }
        this.blocks.set(chunk.index, block)
      }
      if (!block.arguments && typeof chunk.block.arguments === 'string') block.arguments = chunk.block.arguments
    } else if (chunk.type === 'block-end' && (chunk.block?.type === 'text' || chunk.block?.type === 'reasoning')) {
      const type = chunk.block.type === 'text' ? 'text' : 'thinking'
      let block = this.blocks.get(chunk.index)
      if (!block) {
        block = { type, text: '' }
        this.blocks.set(chunk.index, block)
      }
      if (!block.text && typeof chunk.block.text === 'string') block.text = chunk.block.text
    } else if (chunk.type === 'usage') {
      if (Number.isFinite(chunk.usage?.inputTokens)) this.inputTokens = chunk.usage.inputTokens
      if (Number.isFinite(chunk.usage?.outputTokens)) this.outputTokens = chunk.usage.outputTokens
    } else if (chunk.type === 'finish') {
      this.finishKind = chunk.reason?.kind || 'stop'
      this.failure = chunk.reason?.failure
    }
  }

  message() {
    if (this.failure) throw new Error(this.failure.message || this.failure.code || 'DSH model request failed')
    const content = []
    let sawTool = false
    for (const block of this.blocks.values()) {
      if (block.type === 'tool_use') {
        sawTool = true
        let input = {}
        try { input = JSON.parse(block.arguments || '{}') } catch { input = {} }
        content.push({ type: 'tool_use', id: block.id, name: block.name, input })
      } else if (block.type === 'thinking') {
        content.push({ type: 'thinking', thinking: block.text, signature: '' })
      } else if (block.text) {
        content.push({ type: 'text', text: block.text })
      }
    }
    if (!content.length) content.push({ type: 'text', text: '(The model returned no visible content.)' })
    const stopReason = sawTool || this.finishKind === 'tool-calls'
      ? 'tool_use'
      : this.finishKind === 'max-tokens' ? 'max_tokens' : 'end_turn'
    return {
      id: this.id,
      type: 'message',
      role: 'assistant',
      model: this.model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: this.inputTokens, output_tokens: this.outputTokens },
    }
  }
}
