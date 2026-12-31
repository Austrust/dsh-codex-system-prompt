const route = 'newapi-codex'
export const astra = 'gpt-6.3-astra'
const matches = (provider, model) => provider === route && model === astra
const selected = o => matches(o?.provider, o?.model) && o.reasoningEffort === 'persistent'
const hour = 3600000
const refreshMs = 12 * hour
const budgetMs = 24 * hour
const utc = ms => new Date(ms).toISOString().slice(0,19).replace('T',' ') + ' UTC'
const developer = text => ({type:'message', role:'developer', content:[{type:'input_text',text}]})

// Apply only to the outgoing projection. DSH keeps its own tools and history,
// so an effort change or a compaction can't replay another turn's deadline.
export function persistentBody(body, clock) {
  const names = new Set(body.tools?.map(t => t.name))
  const wait = names.has('wait_agent') ? 'Use `wait_agent` within its allowed duration and recheck after waking.'
    : 'Use available waiting mechanisms within their limits and recheck after waking.'
  // Standalone DSH guidance. No CLI files or account snapshots are required.
  const mode = [
    'Work through the requested task and verify each deliverable. Stay within the user’s permissions and respect cancellation.',
    'If a step fails, check the cause and try a safe alternative. Continue independent work while dependencies are pending.',
    'Report meaningful progress. Before waiting, explain what remains to check. '+wait,
    'Finish when the result is verified. If progress needs new input or permission, explain the blocker and what you completed.',
  ].join('\n')
  const timing = 'Use the latest UTC reminder to plan the remaining work. Respect any earlier user deadline. At the deadline report results and unfinished work.'
  const deadline = `The task deadline is ${utc(clock.deadline)}.`
  const input = [...body.input]
  let start = 0
  while (['developer','system'].includes(input[start]?.role)) start++
  input.splice(start, 0, developer(`<persistent_mode>\n${mode}\n</persistent_mode>`))
  const at = input.findLastIndex(x => x.role === 'user')
  input.splice(at < 0 ? start+1 : at, 0, developer(`<developer_instructions>${timing}</developer_instructions>\n\n${deadline}`))
  input.push(developer(`<current_time_reminder>It is ${utc(clock.time)}.</current_time_reminder>`))
  const next = {...body, input, store:false, reasoning:{effort:'disabled',context:'all_turns'}}
  if (!clock.explicitMax) delete next.max_output_tokens
  return next
}

export function describe(info) {
  if (!matches(info.provider, info.id) || !info.reasoning?.efforts?.length) return info
  const efforts = info.reasoning.efforts.filter(item => item.id !== 'persistent')
  return {...info, reasoning:{...info.reasoning, efforts:[...efforts, {id:'persistent',name:'Persistent',
    description:'持续推进并验证长任务。仅限主会话，可能消耗更多额度。'}]}}
}

// The pi-ai profile schema accepts only fixed thinking levels. Advertise the
// preset on both exact-model paths, and consume it after DSH validates and
// freezes the selected call but before pi-ai validates its native levels.
function decorate(adapter) {
  const originalResolve = adapter.resolveModel, originalPrepare = adapter.prepareCall
  const own = ['resolveModel','prepareCall'].map(key => Object.getOwnPropertyDescriptor(adapter,key))
  function resolve(provider, model, ...rest) {
    const info = originalResolve.call(this, provider, model, ...rest)
    return matches(provider,model) ? Promise.resolve(info).then(describe) : info
  }
  function prepare(provider, model, ...rest) {
    const result = originalPrepare.call(this, provider, model, ...rest)
    if (!matches(provider,model)) return result
    return Promise.resolve(result).then(call => ({...call, model:describe(call.model), stream(options) {
      if (!selected(options)) return call.stream(options)
      const {reasoningEffort, ...native} = options
      return call.stream(native)
    }}))
  }
  adapter.resolveModel = resolve
  adapter.prepareCall = prepare
  return () => {
    for (const [i,key,fn] of [[0,'resolveModel',resolve],[1,'prepareCall',prepare]]) {
      if (adapter[key] !== fn) continue
      if (own[i]) Object.defineProperty(adapter,key,own[i])
      else delete adapter[key]
    }
  }
}

// Recover the turn clock after a host restart, including any 12-hour renewals.
async function restore(session, turn, signal) {
  if (!session.readEvents) return
  const start = session.inheritedEventCount ?? 0, steps = []
  for (let end=session.seq; end>start; end-=128) {
    const events = await session.readEvents(Math.max(start,end-128),end)
    signal.throwIfAborted()
    for (const event of events.toReversed()) {
      if (event.type==='turn/end') return
      if (event.data?.turn!==turn) continue
      if (event.type==='step/start') steps.push(event.time)
      if (event.type==='turn/start') return steps.reduceRight(renew,event.time)
    }
  }
}
function renew(anchor, now) { return now-anchor >= refreshMs ? now : anchor }

export function installPersistent(ctx, now=Date.now) {
  const live = new Map(), clocks = new WeakMap()
  let current, undo, disposed=false
  const connect = () => {
    let adapter
    try { adapter=ctx.llm.registration(route).adapter } catch (error) {
      if (error.code !== 'NO_ADAPTER') throw error
    }
    if (disposed || current===adapter) return
    undo?.()
    current=adapter
    undo=adapter && decorate(adapter)
  }
  connect()
  ctx.on('llm/adapters-updated',connect)
  if (current) ctx.llm.emitAdaptersUpdated?.()
  ctx.on('session/event',(session,event)=>{
    if (event.type==='turn/start') clocks.set(session,{turn:event.data.turn,anchor:event.time})
    if (event.type==='turn/end') clocks.delete(session)
    if (event.type==='turn/start'||event.type==='turn/end') live.delete(session.id)
  })
  ctx.on('agent/pre-step',async ({agent,turn,signal,modelSelection},next)=>{
    const decision=await next()
    const session=agent?.session
    if (!session?.id) return decision
    live.delete(session.id)
    if (!selected(modelSelection) || decision.kind==='reject' || signal.aborted || disposed) return decision
    if (['side','subagent'].includes(session.header?.origin)) return decision
    let clock=clocks.get(session)
    if (clock?.turn!==turn) {
      const anchor=await restore(session,turn,signal)
      if (disposed || signal.aborted || clocks.get(session)!==clock) return decision
      clock={turn,anchor:anchor ?? now()}
      clocks.set(session,clock)
    }
    const time=now()
    clock.anchor=renew(clock.anchor,time)
    live.set(session.id,{signal,time,deadline:clock.anchor+budgetMs})
    return decision
  })
  ctx.on('dispose',()=>{
    disposed=true
    live.clear()
    undo?.()
    if (current) ctx.llm.emitAdaptersUpdated?.()
  })
  return options => {
    if (!selected(options) || options.purpose!=null) return
    const state=live.get(options.sessionId)
    if (!state || state.signal.aborted || disposed) return
    return {...state,explicitMax:options.maxTokens!=null}
  }
}
