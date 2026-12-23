import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBridgeServer } from './lib/server.js'
import { removeState, statePathFor, writeState } from './lib/state.js'
import { runClaudeCode } from './lib/runner.js'
import { workspaceDirectory } from './lib/workspace.js'
import { RunEventStore } from './lib/run-events.js'
import { registerRunRoutes } from './lib/run-routes.js'
import { ClaudeSessionStore } from './lib/session-store.js'
import { ConversationEventStore } from './lib/conversation-store.js'
import { registerConversationRoutes } from './lib/conversation-routes.js'

export const name = 'claude-code-bridge'
export const inject = ['llm', 'skills']

const packageDirectory = path.dirname(fileURLToPath(import.meta.url))
function runtimePackageRoot() {
  if (process.env.DSH_INSTALL_DIR) return process.env.DSH_INSTALL_DIR
  if (process.versions.electron) {
    const executableDirectory = path.dirname(process.execPath)
    for (const resources of ['resources', 'Resources']) {
      const candidate = path.join(executableDirectory, resources, 'app.asar', 'dsh')
      if (existsSync(path.join(candidate, 'package.json'))) return candidate
    }
  }
  for (const start of [process.cwd(), process.argv[1] ? path.dirname(process.argv[1]) : packageDirectory, packageDirectory]) {
    let current = path.resolve(start)
    for (let depth = 0; depth < 8; depth++) {
      if (existsSync(path.join(current, 'node_modules', '@deepseek-ai', 'schemastery', 'package.json'))) return current
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return path.join(packageDirectory, '..')
}
const runtimeRequire = createRequire(path.join(runtimePackageRoot(), 'package.json'))
const z = runtimeRequire('@deepseek-ai/schemastery')
const companion = path.join(packageDirectory, 'bin', 'dsh-claude.mjs')

export const Config = z.object({
  provider: z.string().default('').description('DSH provider route. Leave empty with model to use the current DSH default.'),
  model: z.string().default('').description('DSH model id. Leave empty with provider to use the current DSH default.'),
  modelAlias: z.string().default('dsh').description('Model name Claude Code sends to the bridge.'),
  port: z.number().min(0).max(65535).default(0).description('Loopback TCP port. 0 lets the OS choose a free port.'),
  requestTimeoutMs: z.number().min(1000).default(600000).description('Maximum duration of one bridged model request.'),
  maxRequestBodyBytes: z.number().min(1024).default(33554432).description('Maximum accepted Anthropic request body size.'),
  maxTokens: z.number().min(1).description('Optional output-token cap override for Claude Code requests.'),
  reasoningEffort: z.string().description('Optional DSH reasoning effort override, for example low, medium, high, or off.'),
  visionMode: z.union(['auto', 'text_only']).default('auto').description('auto admits base64 images through DSH attachments; text_only replaces them with placeholders.'),
  statusTool: z.boolean().default(true).description('Expose the claude_code_status tool to DSH agents.'),
  runTool: z.boolean().default(true).description('Expose the claude_code_run tool to DSH agents.'),
  slashCommand: z.boolean().default(true).description('Register the /claude command used by the conversation agent selector.'),
  claudePermissionMode: z.string().default('acceptEdits').description('Claude Code permission mode for non-interactive runs. acceptEdits allows file edits; pre-approved Bash runs with the current user permissions.'),
  claudeAllowedTools: z.string().default('Read,Glob,Grep,Edit,Write,Bash').description('Comma-separated Claude Code tools pre-approved for non-interactive runs. The default includes file editing and Bash/Git.'),
  claudeMaxTurns: z.number().min(1).default(20).description('Maximum Claude Code turns per invoked task.'),
  runTimeoutMs: z.number().min(1000).default(600000).description('Maximum duration of one Claude Code task.'),
  claudeNodePath: z.string().default('').description('Optional Node executable for npm Claude Code shims. Empty uses the DSH bundled Node when available.'),
})

function profileDirectory() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'profiles', process.env.DSH_PROFILE || 'desktop')
}

async function selectionFor(ctx, config, signal, sessionSelection) {
  let provider = String(sessionSelection?.provider || config.provider || '').trim()
  let model = String(sessionSelection?.model || config.model || '').trim()
  if (!provider && !model) {
    const defaults = ctx.get('agentDefaultModel')
    const selection = defaults?.currentSelection?.()
    provider = String(selection?.provider || '').trim()
    model = String(selection?.model || '').trim()
  }
  if (!provider || !model) {
    throw new Error('Set both provider and model in the claude-code-bridge plugin config, or select a default model in DSH.')
  }
  const modelInfo = await ctx.llm.resolveModelInfo(provider, model, signal)
  return {
    provider,
    model,
    modelInfo,
    maxTokens: config.maxTokens,
    reasoningEffort: String(sessionSelection?.reasoningEffort || config.reasoningEffort || '').trim() || undefined,
    visionMode: config.visionMode,
  }
}

async function claudePath(ctx) {
  const explicit = process.env.CLAUDE_CODE_CLI_PATH
  const subprocess = ctx.get('subprocess')
  if (!subprocess) return explicit || null
  try {
    return await subprocess.resolveExecutable(explicit || 'claude')
  } catch {
    return explicit || null
  }
}

function statusTool(status) {
  return {
    name: 'claude_code_status',
    description: 'Show the local Claude Code bridge status and the command that launches Claude Code with the current DSH model. Does not expose provider credentials or the loopback token.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute() {
      return status()
    },
  }
}

function runTool(run) {
  return {
    name: 'claude_code_run',
    description: 'Run a non-interactive task with the installed Claude Code CLI inside the current DSH Session workspace. Claude Code uses the local DSH model bridge, resumes saved context for this DSH Session, and returns its final result and run metadata. File edits and Bash/Git are pre-approved by default and run with the current user permissions; DSH does not prompt for each tool.',
    host: 'independent',
    isConcurrencySafe: false,
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Complete task for Claude Code.' },
        cwd: { type: 'string', description: 'Optional absolute working directory inside the current DSH Session workspace. Defaults to the Session directory.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(args, exec) {
      return run(args.prompt, args.cwd, exec.agent, exec.signal, () => {})
    },
  }
}

function commandText(result) {
  const seconds = (Number(result.durationMs) || 0) / 1000
  let metadata = `Claude Code · ${result.numTurns} turns · ${seconds.toFixed(1)}s`
  if (result.usage) metadata += ` · ${result.usage.inputTokens || 0} in / ${result.usage.outputTokens || 0} out`
  const denials = result.permissionDenials ? ` · ${result.permissionDenials} permission denials` : ''
  return `${result.text}\n\n${metadata}${denials}`
}

function dshSkillPrompt(skills) {
  if (!skills.length) return ''
  const rows = []
  let length = 0
  for (const skill of skills.slice(0, 40)) {
    const location = skill.path || (skill.resourceBase?.kind === 'directory' ? path.join(skill.resourceBase.path, 'SKILL.md') : '')
    const source = location ? `\n  Source: ${location}\n  Open this source with the Read tool.` : skill.resourceBase?.kind === 'url' ? `\n  Source URL: ${skill.resourceBase.url}\n  Fetch this source with Bash/curl if needed.` : '\n  No locally readable source; follow the description.'
    const row = `- ${skill.name}: ${skill.description}${skill.whenToUse ? ` When to use: ${skill.whenToUse}` : ''}${source}`
    if (length + row.length > 12000) break
    rows.push(row)
    length += row.length
  }
  return `DeepSeek Harness skills are available in this workspace. When a skill is relevant, read or fetch its source as instructed, then follow it. Do not claim you used a skill without loading it.\n\n${rows.join('\n')}`
}

export async function apply(ctx, config) {
  for (const key of ['port', 'requestTimeoutMs', 'maxRequestBodyBytes', 'maxTokens', 'claudeMaxTurns', 'runTimeoutMs']) {
    if (config[key] !== undefined && !Number.isInteger(config[key])) {
      throw new Error(`${key} must be an integer`)
    }
  }
  if (!String(config.modelAlias || '').trim()) throw new Error('modelAlias must not be empty')
  const token = randomBytes(32).toString('base64url')
  const runSelections = new Map()
  const runUsage = new Map()
  const stateFile = statePathFor(profileDirectory())
  const executable = await claudePath(ctx)
  let activeSelection
  let selectionError
  try {
    activeSelection = await selectionFor(ctx, config)
  } catch (cause) {
    selectionError = cause instanceof Error ? cause.message : String(cause)
    ctx.logger?.warn?.(`[claude-code-bridge] model is not ready: ${selectionError}`)
  }

  const bridge = createBridgeServer({
    llm: ctx.llm,
    attachments: ctx.get('attachments'),
    resolveSelection: (signal, req) => {
      const runId = String(req?.headers?.['x-dsh-claude-run'] || '')
      return runSelections.get(runId) || selectionFor(ctx, config, signal)
    },
    onUsage: (runId, usage) => {
      if (!runId || !runSelections.has(runId)) return
      const current = runUsage.get(runId) || { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 }
      for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens']) current[key] = (current[key] || 0) + (Number(usage?.[key]) || 0)
      runUsage.set(runId, current)
      try { conversationStore.publish(runId, { type: 'usage', ...current }) } catch {}
      try { runEvents.publish(runId, { type: 'usage', ...current }) } catch {}
    },
    token,
    modelAlias: config.modelAlias,
    requestTimeoutMs: config.requestTimeoutMs,
    maxRequestBodyBytes: config.maxRequestBodyBytes,
    logger: ctx.logger,
  })
  const port = await bridge.start(config.port)
  const state = {
    version: 1,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    baseURL: bridge.baseURL,
    token,
    provider: activeSelection?.provider || config.provider || '',
    model: activeSelection?.model || config.model || '',
    modelAlias: config.modelAlias,
    claudePath: executable,
    statePath: stateFile,
  }
  try {
    await writeState(stateFile, state)
  } catch (cause) {
    await bridge.stop()
    throw cause
  }

  const status = async () => {
    let current = activeSelection
    let currentError = selectionError
    try {
      current = await selectionFor(ctx, config)
      currentError = undefined
    } catch (cause) {
      currentError = cause instanceof Error ? cause.message : String(cause)
    }
    return {
      running: true,
      provider: current?.provider || null,
      model: current?.model || null,
      modelAlias: state.modelAlias,
      baseURL: state.baseURL,
      claudePath: state.claudePath,
      statePath: state.statePath,
      selectionError: currentError || null,
      launchCommand: `node "${companion}" --state "${state.statePath}"`,
      hint: currentError
        ? 'Select a DSH default model or set provider and model in the plugin config.'
        : 'Run the launch command in a terminal. Claude Code will use the current DSH model above.',
    }
  }

  if (config.statusTool) {
    const tools = ctx.get('tools')
    if (tools) ctx.effect(() => tools.register(statusTool(status)))
  }
  const runEvents = new RunEventStore()
  ctx.effect(() => registerRunRoutes(ctx, runEvents), 'claude-code-bridge: run routes')
  ctx.effect(() => () => runEvents.dispose(), 'claude-code-bridge: run event store')
  const conversationStore = new ConversationEventStore(path.join(path.dirname(stateFile), 'conversations'))
  ctx.effect(() => () => conversationStore.dispose(), 'claude-code-bridge: conversation store')
  const sessionStore = new ClaudeSessionStore(path.join(path.dirname(stateFile), 'claude-sessions'))
  const sessionStates = new Map()
  const sessionStateFor = sessionId => {
    let state = sessionStates.get(sessionId)
    if (!state) {
      state = { generation: 0, active: 0, controllers: new Set() }
      sessionStates.set(sessionId, state)
    }
    return state
  }
  const run = async (prompt, cwd, agent, signal, onEvent, options = {}) => {
    const reserved = options.reserved === true
    const sessionState = agent?.id ? sessionStateFor(agent.id) : undefined
    const generation = options.generation ?? sessionState?.generation
    const providedController = Boolean(options.controller)
    const controller = options.controller || (sessionState ? new AbortController() : undefined)
    const forwardAbort = () => controller.abort(signal.reason)
    if (controller) {
      if (!reserved) sessionState.active++
      if (!providedController) {
        sessionState.controllers.add(controller)
        if (signal.aborted) forwardAbort()
        else signal.addEventListener('abort', forwardAbort, { once: true })
      }
    }
    const runSignal = controller?.signal || signal
    try {
      if (sessionState && !reserved && sessionState.active > 1) throw new Error('A Claude Code task is already running in this DSH Session. Wait for it to finish or reset it.')
      const modelSelection = agent?.session?.projections?.faceOf('modelSelection')?.getSnapshot()?.next
      const selection = await selectionFor(ctx, config, runSignal, modelSelection)
      if (options.runId) runSelections.set(options.runId, selection)
      const subprocess = ctx.get('subprocess')
      if (!subprocess) throw new Error('The DSH subprocess service is unavailable')
      const workingDirectory = ctx.get('workingDirectory')
      const boundary = agent?.session && workingDirectory ? workingDirectory.get(agent.session) : process.cwd()
      const requested = cwd || boundary
      if (!path.isAbsolute(requested)) throw new Error('cwd must be an absolute path')
    const directory = await workspaceDirectory(requested, boundary)
    if (sessionState && sessionState.generation !== generation) throw new Error('Claude Code context was reset before the task started.')
    if (runSignal.aborted) throw runSignal.reason instanceof Error ? runSignal.reason : new Error('Claude Code task cancelled')
    let systemPrompt = ''
    try {
      const skills = await ctx.skills?.list({ cwd: directory, signal: runSignal }) || []
      systemPrompt = dshSkillPrompt(skills.filter(skill => skill.invocation?.modelInvocable !== false))
    } catch (cause) {
      onEvent?.({ type: 'notice', text: `Could not load DSH skills: ${cause instanceof Error ? cause.message : String(cause)}` })
    }
    const previous = agent?.id ? await sessionStore.get(agent.id) : undefined
    const resumeSessionId = previous?.cwd === directory ? previous.claudeSessionId : undefined
    if (previous && !resumeSessionId) onEvent?.({ type: 'notice', text: 'Working directory changed; starting a new Claude session.' })
    else if (resumeSessionId) onEvent?.({ type: 'notice', text: `Resuming Claude session ${resumeSessionId}` })
    const execute = resume => runClaudeCode({
      subprocess,
      state,
      prompt,
      cwd: directory,
      signal: runSignal,
      permissionMode: options.permissionMode || config.claudePermissionMode,
      allowedTools: options.permissionMode === 'dontAsk' ? 'Read,Glob,Grep' : String(config.claudeAllowedTools || '').trim(),
      maxTurns: config.claudeMaxTurns,
      timeoutMs: config.runTimeoutMs,
      nodePath: String(config.claudeNodePath || '').trim() || undefined,
      stream: Boolean(onEvent),
      onEvent: event => {
        if (event.type === 'init' && event.sessionId && agent?.id && sessionState?.generation === generation) {
          void sessionStore.set(agent.id, { claudeSessionId: event.sessionId, cwd: directory })
            .then(() => { if (sessionState.generation !== generation) return sessionStore.delete(agent.id) })
            .catch(() => {})
        }
        onEvent?.(event)
      },
      resumeSessionId: resume,
      persistSession: true,
      runId: options.runId,
      systemPrompt,
    })
    let result
    try {
      result = await execute(resumeSessionId)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (!resumeSessionId || !/no conversation found|session (?:id )?not found|invalid session(?: id)?|could not find session|failed to resume session/i.test(message)) throw cause
      onEvent?.({ type: 'notice', text: 'Previous Claude session is unavailable; starting a new session.' })
      result = await execute(undefined)
    }
    if (agent?.id && result.sessionId && sessionState?.generation === generation) {
      try {
        await sessionStore.set(agent.id, { claudeSessionId: result.sessionId, cwd: directory })
        if (sessionState.generation !== generation) await sessionStore.delete(agent.id)
      } catch (cause) {
        onEvent?.({ type: 'notice', text: `Could not save Claude context: ${cause instanceof Error ? cause.message : String(cause)}` })
      }
    }
    return result
    } finally {
      if (controller) {
        if (!reserved) sessionState.active--
        if (!providedController) {
          sessionState.controllers.delete(controller)
          signal.removeEventListener('abort', forwardAbort)
        }
      }
    }
  }
  const runWithConversation = async ({ agent, runId, prompt, cwd, signal, source, onEvent, onStarted, onSettled, permissionMode, userPublished }) => {
    if (!agent?.id) return run(prompt, cwd, agent, signal, onEvent)
    const state = sessionStateFor(agent.id)
    if (state.active > 0) throw new Error('A Claude Code task is already running in this DSH Session. Wait for it to finish or reset it.')
    state.active++
    const generation = state.generation
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(signal.reason)
    state.controllers.add(controller)
    if (signal.aborted) forwardAbort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
    let started = false
    try {
      await conversationStore.startRun(agent.id, runId, { task: prompt, cwd, source, userPublished })
      started = true
      onStarted?.()
      const result = await run(prompt, cwd, agent, signal, event => {
        conversationStore.publish(runId, event)
        onEvent?.(event)
      }, { reserved: true, generation, controller, runId, permissionMode })
      result.usage = runUsage.get(runId)
      onEvent?.({ type: 'run_end', status: 'success', usage: result.usage || null })
      await conversationStore.finishRun(runId, 'success', undefined, result.usage)
      return result
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (started) {
        try { conversationStore.publish(runId, { type: 'error', message }) } catch {}
        onEvent?.({ type: 'run_end', status: 'error', reason: message, usage: runUsage.get(runId) || null })
        try { await conversationStore.finishRun(runId, 'error', message, runUsage.get(runId)) } catch {}
      }
      throw cause
    } finally {
      state.active--
      state.controllers.delete(controller)
      signal.removeEventListener('abort', forwardAbort)
      runSelections.delete(runId)
      runUsage.delete(runId)
      onSettled?.()
    }
  }
  const webQueues = new Map()
  const activeWebRuns = new Map()
  const resetSession = async sessionId => {
    await authorizeSession(sessionId, 'reset')
    webQueues.delete(sessionId)
    const state = sessionStateFor(sessionId)
    state.generation++
    for (const controller of state.controllers) controller.abort(new Error('Claude Code context was reset'))
    await sessionStore.delete(sessionId)
  }
  const cancelSession = async sessionId => {
    await authorizeSession(sessionId, 'cancel')
    webQueues.delete(sessionId)
    const state = sessionStateFor(sessionId)
    state.generation++
    for (const controller of state.controllers) controller.abort(new Error('Claude Code task cancelled'))
  }
  const authorizeSession = (sessionId, action) => {
    const agent = ctx.get('agents')?.get(sessionId)
    if (!agent) throw Object.assign(new Error('The selected DSH Session is not live.'), { statusCode: 404 })
    const session = ctx.get('sessions')?.get(sessionId)
    if (!session) throw Object.assign(new Error('The selected DSH Session is not open.'), { statusCode: 409 })
    if (action === 'messages') {
      const boundary = ctx.get('agents')?.turnBoundaryOf(agent.session)
      if (boundary?.openTurnStartSeq != null) throw Object.assign(new Error('A DSH task is still running in this Session. Wait for it to finish before sending a Claude Code message.'), { statusCode: 409 })
    }
    return agent
  }
  const launchWebRun = async (sessionId, item, waitForStarted) => {
    const agent = ctx.get('agents')?.get(sessionId)
    if (!agent) throw new Error('The selected DSH Session is not live.')
    activeWebRuns.set(sessionId, item.runId)
    let resolveStarted
    let rejectStarted
    const started = new Promise((resolve, reject) => { resolveStarted = resolve; rejectStarted = reject })
    void runWithConversation({
      agent,
      runId: item.runId,
      prompt: item.prompt,
      signal: new AbortController().signal,
      source: 'web',
      onStarted: resolveStarted,
      onSettled: () => {
        if (activeWebRuns.get(sessionId) === item.runId) activeWebRuns.delete(sessionId)
        void drainWebQueue(sessionId)
      },
      permissionMode: item.permissionMode,
      userPublished: item.userPublished,
    }).catch(rejectStarted)
    if (waitForStarted) await started
    return item.runId
  }
  const drainWebQueue = async sessionId => {
    if (activeWebRuns.has(sessionId)) return
    const queue = webQueues.get(sessionId)
    if (!queue?.length) return
    const item = queue.shift()
    if (!queue.length) webQueues.delete(sessionId)
    try { await launchWebRun(sessionId, item, false) } catch {}
  }
  const startWebRun = async (sessionId, prompt, permissionMode) => {
    authorizeSession(sessionId, 'messages')
    if (activeWebRuns.has(sessionId)) {
      const runId = `web-${randomUUID()}`
      const queue = webQueues.get(sessionId) || []
      queue.push({ runId, prompt, permissionMode, userPublished: false })
      webQueues.set(sessionId, queue)
      await conversationStore.publishQueuedUser(sessionId, runId, prompt)
      return { runId, queued: true }
    }
    const runId = `web-${randomUUID()}`
    await launchWebRun(sessionId, { runId, prompt, permissionMode, userPublished: false }, true)
    return { runId, queued: false }
  }
  const getChanges = async sessionId => {
    authorizeSession(sessionId, 'changes')
    const agent = ctx.get('agents')?.get(sessionId)
    const workingDirectory = ctx.get('workingDirectory')
    if (!agent || !workingDirectory) throw new Error('The selected DSH Session is not live.')
    const directory = await workspaceDirectory(workingDirectory.get(agent.session), workingDirectory.get(agent.session))
    const subprocess = ctx.get('subprocess')
    if (!subprocess) throw new Error('The DSH subprocess service is unavailable')
    const git = await subprocess.resolveExecutable('git')
    const runGit = async args => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error('Git command timed out')), 10000)
      try {
        const handle = await subprocess.spawn({
          argv: [git, '-C', directory, ...args],
          cwd: directory,
          env: {},
          stdio: { stdin: 'ignore', stdout: { maxBytes: 2 * 1024 * 1024, spill: { maxBytes: 8 * 1024 * 1024 } }, stderr: { maxBytes: 1024 * 1024, spill: { maxBytes: 4 * 1024 * 1024 } } },
          graceMs: 5000,
          signal: controller.signal,
        })
        controller.signal.addEventListener('abort', () => handle.terminate(), { once: true })
        const outcome = await handle.done
        return {
          exitCode: outcome.exitCode,
          stdout: handle.collected.stdout?.readFrom(0).text || '',
          stderr: handle.collected.stderr?.readFrom(0).text || '',
        }
      } finally {
        clearTimeout(timer)
      }
    }
    const status = await runGit(['status', '--porcelain=v1', '-b'])
    if (status.exitCode !== 0) return { cwd: directory, branch: null, files: [], diff: '', stagedDiff: '', error: status.stderr.trim() || 'Not a git repository' }
    const lines = status.stdout.split(/\r?\n/).filter(Boolean)
    const branch = lines[0]?.replace(/^##\s+/, '').split('...')[0] || null
    const files = lines.slice(1).map(line => ({ status: line.slice(0, 2), path: line.slice(3) }))
    const [diff, staged] = await Promise.all([
      runGit(['diff', '--no-ext-diff', '--unified=3']),
      runGit(['diff', '--cached', '--no-ext-diff', '--unified=3']),
    ])
    if (diff.exitCode !== 0 || staged.exitCode !== 0) return { cwd: directory, branch, files, diff: '', stagedDiff: '', error: (diff.stderr || staged.stderr).trim() || 'Git diff failed' }
    return { cwd: directory, branch, files, diff: diff.stdout.slice(0, 2 * 1024 * 1024), stagedDiff: staged.stdout.slice(0, 2 * 1024 * 1024) }
  }
  const listModels = async () => {
    const providers = ctx.llm.listProviders()
    const groups = await Promise.all(providers.map(async provider => {
      let models = []
      try { models = await ctx.llm.listModels(provider.id) } catch {}
      return { provider: provider.id, name: provider.name, models }
    }))
    return { groups }
  }
  const setModel = async (sessionId, selection) => {
    authorizeSession(sessionId, 'model')
    const agent = ctx.get('agents')?.get(sessionId)
    if (!agent) throw new Error('The selected DSH Session is not live.')
    if (sessionStateFor(sessionId).active > 0) throw Object.assign(new Error('A Claude Code task is still running in this Session. Wait for it to finish before switching models.'), { statusCode: 409 })
    await ctx.llm.resolveModelInfo(selection.provider, selection.model)
    agent.session.append('model/selection', { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}) })
    return { ok: true }
  }
  ctx.effect(() => registerConversationRoutes(ctx, conversationStore, { startRun: startWebRun, reset: resetSession, cancel: cancelSession, changes: getChanges, authorize: authorizeSession, models: listModels, setModel }), 'claude-code-bridge: conversation routes')
  if (config.runTool) {
    const tools = ctx.get('tools')
    if (tools) ctx.effect(() => tools.register(runTool((prompt, cwd, agent, signal) => runWithConversation({
      agent,
      runId: `tool-${randomUUID()}`,
      prompt,
      cwd,
      signal,
      source: 'tool',
    }))))
  }
  const commands = ctx.get('commands')
  if (config.slashCommand && commands) {
    ctx.effect(() => commands.register({
      name: 'claude',
      description: 'Run a non-interactive Claude Code task in the DSH workspace and resume saved context for this Session. File edits and Bash/Git are pre-approved by default; no per-tool DSH approval.',
      input: { hint: '<task>' },
      async handler({ agent, commandId, rawInput, signal }) {
        const runId = `${agent.id}:${commandId}`
        runEvents.create(runId, { sessionId: agent.id, task: rawInput.trim(), startedAt: Date.now() })
        try {
          const result = await runWithConversation({
            agent,
            runId,
            prompt: rawInput.trim(),
            signal,
            source: 'command',
            onEvent: event => runEvents.publish(runId, event),
          })
          runEvents.finish(runId)
          return { kind: 'success', text: commandText(result) }
        } catch (cause) {
          try { runEvents.publish(runId, { type: 'error', message: cause instanceof Error ? cause.message : String(cause) }) } catch {}
          try { runEvents.finish(runId) } catch {}
          return { kind: 'error', text: cause instanceof Error ? cause.message : String(cause) }
        }
      },
    }))
    ctx.effect(() => commands.register({
      name: 'claude-reset',
      description: 'Forget the saved Claude Code context mapping for this DSH Session. Local Claude transcripts are not deleted.',
      async handler({ agent }) {
        await resetSession(agent.id)
        return { kind: 'success', text: 'Saved Claude Code context mapping reset for this Session. Local Claude transcripts were not deleted.' }
      },
    }))
  }
  ctx.effect(() => async () => {
    for (const state of sessionStates.values()) for (const controller of state.controllers) controller.abort(new Error('Claude Code bridge stopped'))
    sessionStates.clear()
    await bridge.stop()
    await removeState(stateFile, token)
  })
  ctx.logger?.info?.(`[claude-code-bridge] listening on ${bridge.baseURL}; provider=${state.provider || '(unresolved)'}; model=${state.model || '(unresolved)'}`)
}
