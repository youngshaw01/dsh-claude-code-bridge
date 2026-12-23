function bounded(value, limit = 200_000) {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit - 1)}…[truncated]` : text
}

function boundedJson(value, limit = 200_000) {
  if (value == null) return value
  let text
  try { text = JSON.stringify(value) } catch { return '[unserializable value]' }
  if (text.length <= limit) return value
  return { truncated: true, preview: text.slice(0, limit) }
}

function contentText(content) {
  if (typeof content === 'string') return bounded(content)
  if (!Array.isArray(content)) return content == null ? '' : bounded(JSON.stringify(content))
  const text = content.map(block => {
    if (typeof block === 'string') return block
    if (block?.type === 'text') return String(block.text || '')
    if (block?.type === 'image') return `[image: ${block.source?.media_type || block.source?.mediaType || 'unknown'}]`
    return block?.type ? `[${block.type}]` : String(block ?? '')
  }).join('\n')
  return bounded(text)
}

export function normalizeClaudeEvent(raw) {
  if (!raw || typeof raw !== 'object') return []
  if (raw.type === 'system' && raw.subtype === 'init') {
    return [{
      type: 'init',
      sessionId: raw.session_id || null,
      cwd: raw.cwd || null,
      model: raw.model || null,
      version: raw.claude_code_version || null,
      permissionMode: raw.permissionMode || null,
      tools: Array.isArray(raw.tools) ? raw.tools.map(String) : [],
      mcpServers: Array.isArray(raw.mcp_servers) ? raw.mcp_servers.map(String) : [],
    }]
  }
  if (raw.type === 'assistant') {
    const content = raw.message?.content
    if (typeof content === 'string') return [{ type: 'assistant', text: bounded(content) }]
    if (!Array.isArray(content)) return []
    return content.flatMap((block, index) => {
      if (!block || typeof block !== 'object') return []
      if (block.type === 'text') return [{ type: 'assistant', text: bounded(block.text), messageId: raw.message?.id || null, sessionId: raw.session_id || null, index }]
      if (block.type === 'thinking') return [{ type: 'thinking', text: bounded(block.thinking), messageId: raw.message?.id || null, sessionId: raw.session_id || null, index }]
      if (block.type === 'redacted_thinking') return [{ type: 'thinking', text: '[redacted thinking]', redacted: true }]
      if (block.type === 'tool_use') return [{ type: 'tool_use', id: String(block.id || ''), name: String(block.name || 'tool'), input: boundedJson(block.input ?? {}), messageId: raw.message?.id || null, sessionId: raw.session_id || null, index }]
      return []
    })
  }
  if (raw.type === 'user') {
    const content = raw.message?.content
    if (!Array.isArray(content)) return [{ type: 'notice', text: contentText(content), synthetic: true }]
    return content.flatMap(block => {
      if (!block || typeof block !== 'object') return []
      if (block.type === 'tool_result') {
        return [{
          type: 'tool_result',
          toolUseId: String(block.tool_use_id || ''),
          content: contentText(block.content),
          isError: Boolean(block.is_error),
        }]
      }
      if (block.type === 'text') return [{ type: 'notice', text: bounded(block.text), synthetic: true }]
      return []
    })
  }
  if (raw.type === 'result') {
    return [{
      type: 'result',
      subtype: raw.subtype || null,
      isError: Boolean(raw.is_error),
      text: bounded(raw.result || (Array.isArray(raw.errors) ? raw.errors.join('\n') : '')),
      sessionId: raw.session_id || null,
      durationMs: Number(raw.duration_ms) || 0,
      durationApiMs: Number(raw.duration_api_ms) || 0,
      numTurns: Number(raw.num_turns) || 0,
      stopReason: raw.stop_reason || null,
      costUsd: Number(raw.total_cost_usd) || 0,
      usage: boundedJson(raw.usage ?? null),
      errors: Array.isArray(raw.errors) ? raw.errors.map(String) : [],
      permissionDenials: Array.isArray(raw.permission_denials) ? raw.permission_denials.length : 0,
    }]
  }
  if (raw.type === 'control_request') {
    return [{
      type: 'permission',
      requestId: raw.request_id || null,
      subtype: raw.request?.subtype || null,
      toolName: raw.request?.tool_name || null,
      input: boundedJson(raw.request?.input ?? {}),
    }]
  }
  if (raw.type === 'system' && raw.subtype === 'status') {
    return [{ type: 'status', status: raw.status ?? null, permissionMode: raw.permissionMode || null, text: bounded(raw.status || raw.message || JSON.stringify(raw)) }]
  }
  if (raw.type === 'system' && raw.subtype === 'api_retry') {
    return [{ type: 'retry', message: bounded(raw.message || JSON.stringify(raw)), attempt: raw.attempt ?? null }]
  }
  if (raw.type === 'rate_limit_event') {
    return [{ type: 'rate_limit', details: boundedJson(raw.rate_limit_info ?? raw) }]
  }
  if (raw.type === 'tool_progress') {
    return [{ type: 'tool_progress', toolUseId: raw.parent_tool_use_id || raw.tool_use_id || null, progressId: raw.tool_use_id || null, toolName: raw.tool_name || null, elapsedSeconds: raw.elapsed_time_seconds ?? null, taskId: raw.task_id || null }]
  }
  if (raw.type === 'stream_event') {
    const event = raw.event || {}
    const base = { messageId: event.message?.id || raw.message_id || null, sessionId: raw.session_id || null, index: event.index ?? null }
    if (event.type === 'message_start') return [{ type: 'message_start', ...base, model: event.message?.model || null }]
    if (event.type === 'content_block_start') return [{ type: 'block_start', ...base, blockType: event.content_block?.type || null }]
    if (event.type === 'content_block_delta') {
      if (event.delta?.type === 'text_delta') return [{ type: 'text_delta', ...base, text: bounded(event.delta.text) }]
      if (event.delta?.type === 'thinking_delta') return [{ type: 'thinking_delta', ...base, text: bounded(event.delta.thinking) }]
      if (event.delta?.type === 'input_json_delta') return [{ type: 'tool_input_delta', ...base, partialJson: bounded(event.delta.partial_json) }]
      return []
    }
    if (event.type === 'content_block_stop') return [{ type: 'block_stop', ...base }]
    if (event.type === 'message_delta') return [{ type: 'message_delta', ...base, stopReason: event.delta?.stop_reason || null, usage: event.usage ?? null }]
    return []
  }
  if (raw.type === 'control_response') return [{ type: 'control_response', requestId: raw.response?.request_id || null, subtype: raw.response?.subtype || null, response: boundedJson(raw.response?.response ?? null), error: boundedJson(raw.response?.error ?? null) }]
  return []
}
