import { guardedFetch } from './overload.js'
import { astra, persistentBody } from './persistent.js'
import { checkpoint, timelineReport } from './auxiliary.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

const key = 'newapiCodexCompactionV1'
const codexModels = [astra, 'gpt-6.2-sol']
const maxSize = 2 * 1024 * 1024
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const history = messages => digest(messages.map(({role, content}) => [role, content]))
const instruction = item => ['developer', 'system'].includes(item.role)
const assistant = item => item.role === 'assistant' || ['reasoning', 'function_call', 'custom_tool_call'].includes(item.type)

export function thresholdFor(config, model, reserve) {
  const raw = config.contextWindows?.[model]
  const cap = config.threshold
  if (cap != null && (!Number.isSafeInteger(cap) || cap < 1000)) return null
  if (raw == null) return cap ?? 100000
  // Legacy contextWindows without a percentage are already effective windows.
  const percent = config.effectivePercent ?? 100
  if (!Number.isSafeInteger(raw) || raw <= 0 || !Number.isInteger(percent) || percent < 1 || percent > 100 ||
      !Number.isSafeInteger(reserve ?? 0) || reserve < 0) return null
  const window = Math.floor(raw * percent / 100)
  const limit = Math.floor(Math.min(cap ?? Infinity, window * .8, window - (reserve ?? 0) - 65536))
  return limit >= 1000 ? limit : null
}

// Only normal turns on the two verified gateway models use Codex defaults.
// Keep explicit choices, the session cache key and any structured output schema.
function conversationDefaults(body, options) {
  const next = {...body}
  delete next.temperature
  const reasoning = {...body.reasoning}
  if (options.reasoningEffort !== 'off' || reasoning.effort) {
    if (!reasoning.effort || reasoning.effort === 'none') {
      reasoning.effort = body.model === astra && !options.reasoningEffort ? 'medium' : 'low'
    }
    reasoning.summary ??= 'auto'
    next.reasoning = reasoning
  }
  next.include = [...new Set([...(body.include ?? []), 'reasoning.encrypted_content'])]
  next.text = {verbosity:'low', ...body.text}
  if (body.tools?.length) {
    next.tool_choice ??= 'auto'
    if (next.tool_choice === 'auto') next.parallel_tool_calls ??= true
  }
  return next
}

// Keep DSH history intact. Only shorten the serialized request when BOTH the
// committed transcript and its pi-ai projection still match the saved prefix.
function project(state, body, scope) {
  const { messages } = state.options
  const input = body.input
  // Tool pruning can invalidate recent prefixes on both ordinary and summary turns.
  let remaining = 4
  for (let i = messages.length - 1; i >= 0; --i) {
    const message = messages[i]
    const cp = message.source?.replayState?.response?.[key]
    if (!cp || message.role !== 'assistant') continue
    if (remaining-- === 0) break
    const age = Date.now() - cp.time
    if (cp.scope !== scope || !(age >= 0 && age <= 7 * 86400000) ||
        !Number.isSafeInteger(cp.count) || cp.count < 1 || !Array.isArray(cp.items) ||
        cp.items[0]?.type !== 'compaction' || !cp.items[0].encrypted_content ||
        Buffer.byteLength(JSON.stringify(cp.items)) > maxSize || cp.digest !== digest(cp.items)) break
    if (cp.count >= input.length || cp.prefix !== history(messages.slice(0, i)) ||
        cp.content !== digest(message.content) || cp.wire !== digest(input.slice(0, cp.count))) continue
    let end = cp.count
    while (end < input.length && assistant(input[end])) end++
    if (end === cp.count || end === input.length) break
    const tail = input.slice(end)
    if (!['user', 'developer', 'system'].includes(tail[0].role) &&
        !['function_call_output','custom_tool_call_output'].includes(tail[0].type)) break
    const calls = new Set(cp.items.filter(x => x.type?.endsWith('_call')).map(x => x.call_id))
    for (const item of tail) {
      if (item.type?.endsWith('_call')) calls.add(item.call_id)
      if (item.type?.endsWith('_call_output') && !calls.has(item.call_id)) return input
    }
    return [...input.slice(0, cp.count).filter(instruction), ...cp.items, ...tail]
  }
  return input
}

// Observe SSE without consuming or re-encoding any bytes delivered to pi-ai.
function observe(response, state) {
  const decoder = new TextDecoder()
  let pending = '', items = [], size = 0, failed = false
  function accept(event) {
    if (event.type === 'error' || ['response.failed','response.incomplete'].includes(event.type)) failed = true
    if (event.type === 'response.output_item.done') {
      const item = event.item
      if (item?.type === 'compaction') { items = []; size = 0 }
      if (items.length || (item?.type === 'compaction' && typeof item.encrypted_content === 'string' && item.encrypted_content)) {
        size += Buffer.byteLength(JSON.stringify(item)) + 1
        if (size < maxSize) items.push(item)
        else failed = true
      }
    }
    if (event.type === 'response.completed' && !event.response?.error && (!event.response?.status || event.response.status === 'completed')) {
      const output = event.response?.output
      if (Array.isArray(output)) {
        const n = output.findLastIndex(x => x?.type === 'compaction' && typeof x.encrypted_content === 'string' && x.encrypted_content)
        if (n >= 0) items = output.slice(n)
      }
      if (items.length && Buffer.byteLength(JSON.stringify(items)) <= maxSize) state.items = items
    }
    if (failed) state.items = null
  }
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!failed) {
        try {
          const lines = (pending + decoder.decode(chunk, {stream:true})).split('\n')
          pending = lines.pop()
          if (pending.length > maxSize * 2) throw new Error('oversized event')
          for (const line of lines) {
            if (!line.startsWith('data:')) continue
            const value = line.slice(5).trim()
            if (value && value !== '[DONE]') accept(JSON.parse(value))
          }
        } catch { failed = true; state.items = null }
      }
      controller.enqueue(chunk)
    }
  }))
  return new Response(stream, {status:response.status, statusText:response.statusText, headers:response.headers})
}

async function dispatch(fetcher, state, input, init) {
  let base = fetcher
  const url = typeof input === 'string' ? input : input?.url ?? input?.href
  if (!state || url !== state.config.endpoint || init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string') return base(input, init)
  let body, original, edited
  try {
    body = JSON.parse(init.body)
    const headers = new Headers(init.headers)
    const auth = headers.get('authorization')
    if (!auth || body.model !== state.options.model) return base(input, init)
    if (body.stream === true) base = (url, opts) => guardedFetch(fetcher, url, opts, state.options.signal)
    // DSH labels its own safety checks. Never infer a review from user text.
    if (state.options.purpose === 'auto-review' && state.config.reviewModel === 'official') {
      const {temperature, service_tier, text, context_management, ...review} = body
      review.model = 'codex-auto-review'
      review.reasoning = {...body.reasoning, effort:'low'}
      headers.delete('content-length')
      return base(input, {...init, headers, body:JSON.stringify(review)})
    }
    const main = !state.options.purpose && body.stream === true && Array.isArray(body.input)
    if (main && codexModels.includes(body.model)) body = conversationDefaults(body, state.options)
    const clock = main && state.clock
    const wire = clock ? persistentBody(body,clock) : body
    if (main || body.reasoning?.effort === 'none') {
      if (body.reasoning?.effort === 'none') body.reasoning.effort = 'low'
      headers.delete('content-length')
      init = {...init, headers, body:JSON.stringify(wire)}
    }
    const summary = state.options.purpose === 'compaction'
    if (!state.config.enabled || !state.options.sessionId || (state.options.purpose && !summary) || body.stream !== true || !Array.isArray(body.input) ||
        body.previous_response_id || body.input.some(x => x.type === 'compaction') || body.context_management !== undefined) return base(input, init)
    // pi-ai synthesizes a wire ceiling (often 128k) even when DSH reserves
    // no output. Codex uses the routed reservation before that conversion.
    const reserve = state.options.maxTokens ?? 0
    const limit = thresholdFor(state.config, body.model, reserve)
    if (!limit) return base(input, init)
    const scope = digest([url, auth, state.options.sessionId, body.model, body.instructions, body.tools, ...(clock ? ['persistent'] : [])])
    const projected = project(state, body, scope)
    if (summary && projected === body.input) return base(input, init)
    headers.delete('content-length')
    original = {...init, headers}
    if (summary) {
      // Preserve the requested range and its final instruction. DSH must receive
      // plain summary text, never another provider-generated checkpoint.
      edited = {...original, body:JSON.stringify({...body, input:projected})}
    } else {
      state.items = null
      state.meta = {scope, count:body.input.length, wire:digest(body.input)}
      const sent = projected === body.input ? wire : clock ? persistentBody({...body,input:projected},clock) : {...body,input:projected}
      edited = {...original, body: JSON.stringify({...sent, context_management:[{type:'compaction',compact_threshold:limit}]})}
      state.request = {model:body.model, threshold:limit, reserve, outputCap:sent.max_output_tokens,
        ...(clock ? {preset:'persistent',deadline:new Date(clock.deadline).toISOString()} : {}),
        effort:sent.reasoning?.effort, verbosity:sent.text?.verbosity, parallel:sent.parallel_tool_calls,
        cacheKey:!!sent.prompt_cache_key, original:body.input.length, sent:sent.input.length, reused:projected !== body.input}
      state.fallbackCount = wire.input.length
    }
  } catch (error) { if (state.clock) throw error; return base(input, init) }
  const response = await base(input, edited)
  // A rejected checkpoint or unsupported parameter may be retried once before any output.
  if ([400,422].includes(response.status)) {
    const reason = await response.clone().text().catch(() => '')
    if (/compaction|context_management|encrypted_content|invalid_encrypted/i.test(reason)) {
      await response.body?.cancel().catch(() => {})
      state.meta = null
      if (state.request) state.request = {...state.request, fallback:true, reused:false, sent:state.fallbackCount}
      return base(input, original)
    }
  }
  return state.meta && response.ok && response.body ? observe(response, state) : response
}

export function installCompaction(ctx, config, record) {
  const models = new Set(config.models ?? codexModels)
  const local = new AsyncLocalStorage()
  // pi-ai supplies no per-request fetch hook through DSH. Limit the shim to
  // active target streams and pass concurrent unrelated calls through unchanged.
  let users = 0, wrapped, base
  function acquire() {
    if (users++ !== 0) return
    const previous = globalThis.fetch
    base = previous
    wrapped = (input, init) => {
      const state = local.getStore()
      return state?.active ? dispatch(previous, state, input, init) : previous(input, init)
    }
    globalThis.fetch = wrapped
  }
  function release() {
    if (--users === 0 && globalThis.fetch === wrapped) globalThis.fetch = base
  }
  function transport(options,next) {
    return (async function* () {
      const state = {options, config, active:true, clock:config.persistent?.(options)}
      const blocks = []
      let iterator
      acquire()
      try {
        iterator = local.run(state, () => next()[Symbol.asyncIterator]())
        while (true) {
          const step = await local.run(state, () => iterator.next())
          if (step.done) return
          let event = step.value
          if (event.type === 'block-end') blocks[event.index] = event.block
          if (event.type === 'finish' && ['stop','tool-calls'].includes(event.reason?.kind) &&
              !options.signal?.aborted && event.replayState?.response && state.meta && state.items) {
            const cp = {...state.meta, time:Date.now(), prefix:history(options.messages), content:digest(blocks.filter(Boolean)),
              items:state.items, digest:digest(state.items)}
            event = {...event, replayState:{...event.replayState, response:{...event.replayState.response, [key]:cp}}}
          }
          if (event.type === 'finish' && state.request && record) {
            try { record({...state.request, saved:!!event.replayState?.response?.[key], finish:event.reason?.kind}) } catch { /* advisory only */ }
          }
          yield event
        }
      } finally {
        state.active = false
        release()
        await iterator?.return?.()
      }
    })()
  }
  const nested = new WeakSet()
  function send(request) {
    request.signal?.throwIfAborted()
    nested.add(request)
    return ctx.llm.stream(request)
  }
  ctx.on('llm/stream', (options, next) => {
    if (options.provider !== 'newapi-codex' || !models.has(options.model)) return next()
    const original=()=>transport(options,next)
    if (nested.has(options)) return original()
    if (options.purpose==='timeline-report') return timelineReport(options,original,send)
    if (options.purpose==='compaction' && config.enabled && options.sessionId) {
      const defaultEffort=codexModels.includes(options.model)?'low':undefined
      return checkpoint(options,original,send,config.onSummary,defaultEffort)
    }
    return original()
  })
}
