import assert from 'node:assert/strict'
import test from 'node:test'
import { installPersistent, persistentBody } from '../persistent.js'
import { installCompaction } from '../compaction.js'
import { apply } from '../runtime.js'

const provider='newapi-codex', model='gpt-6.3-astra'
const selected={provider,model,reasoningEffort:'persistent'}
const options={...selected,sessionId:'a',messages:[]}
const epoch=Date.UTC(2026,11,27), hour=3600000
const normal={efforts:[{id:'medium',name:'Medium'}],defaultEffort:'medium'}
const session={id:'a',header:{origin:'root'}}
const input=[{role:'developer',content:'system'},{role:'user',content:'hello'}]
const body={model,input,stream:true,max_output_tokens:128000,tools:[{name:'glob'},{name:'wait_agent'}]}
const endpoint='https://example.invalid/v1/responses'
function setup(){
  const events={}, abort=new AbortController()
  let time=epoch
  const adapter={
    async resolveModel(provider,id){return {provider,id,reasoning:normal}},
    async prepareCall(provider,id){return {model:{provider,id,reasoning:normal},stream:o=>o}},
  }
  const original={...adapter}
  const ctx={llm:{registration:()=>({adapter})},on:(name,f)=>events[name]=f}
  const clock=installPersistent(ctx,()=>time)
  const enter=async (s=session,config=selected,turn=1)=>events['agent/pre-step']({agent:{session:s},turn,modelSelection:config,signal:abort.signal},async()=>({kind:'enter'}))
  const event=(type,s=session)=>events['session/event'](s,{type,data:{turn:1},time})
  return {adapter,events,ctx,original,clock,enter,event,abort,at:ms=>time=ms}
}

test('only advertise Persistent when the configured gateway can handle Astra',async()=>{
  for (const [settings,enabled] of [
    [{cloudCompaction:{endpoint,enabled:false}},true],
    [{cloudCompaction:{endpoint},persistent:false},false],
    [{cloudCompaction:{endpoint},providers:['openai-codex']},false],
    [{cloudCompaction:{endpoint,models:['custom']}},false],
  ]) {
    const events={}
    const adapter={async resolveModel(provider,id){return {provider,id,reasoning:normal}}}
    const ctx={llm:{registration:()=>({adapter})},on:(name,fn)=>events[name]=fn}
    apply(ctx,{...settings,writeStatus:false})
    const info=await adapter.resolveModel(provider,model)
    assert.equal(info.reasoning.efforts.some(e=>e.id==='persistent'),enabled)
    events.dispose?.()
  }
})

test('Astra offers Persistent exactly once for resolution and prepared calls; pi-ai gets native levels',async()=>{
  const {adapter,events,original}=setup()
  events['llm/adapters-updated']()
  for (const [p,m] of [[provider,model],['openai-codex',model],[provider,'gpt-6.2-sol']]) {
    const call=await adapter.prepareCall(p,m)
    assert.deepEqual(await adapter.resolveModel(p,m),call.model)
    assert.equal(call.model.reasoning.defaultEffort,'medium')
    assert.deepEqual(call.model.reasoning.efforts.map(e=>e.id),p===provider&&m===model?['medium','persistent']:['medium'])
    const basic={provider:p,model:m,reasoningEffort:'medium'}
    assert.equal(call.stream(basic),basic)
  }
  assert.equal((await adapter.prepareCall(provider,model)).stream(Object.freeze(options)).reasoningEffort,undefined)
  assert.equal(options.reasoningEffort,'persistent')
  events.dispose()
  assert.deepEqual(adapter,original)
})

test('root clock is turn-scoped, renews after 12h, excludes side agents and auxiliary calls',async()=>{
  const {clock,enter,event,at,abort}=setup()
  event('turn/start');at(epoch+hour);await enter()
  assert.equal(clock(options).deadline,epoch+24*hour)
  for (const purpose of ['auto-review','title','timeline-report','compaction']) assert.equal(clock({...options,purpose}),undefined)
  for (const origin of ['side','subagent']) {
    await enter({id:origin,header:{origin}})
    assert.equal(clock({...options,sessionId:origin}),undefined)
  }
  at(epoch+12*hour);await enter();assert.equal(clock(options).deadline,epoch+36*hour)
  await enter(session,{...selected,reasoningEffort:'max'});assert.equal(clock(options),undefined)
  await enter();event('turn/end');assert.equal(clock(options),undefined)
  await enter();abort.abort();assert.equal(clock(options),undefined)
})

test('resumed steps rebuild the last renewal from immutable session events',async()=>{
  const {clock,enter,at}=setup()
  const e=(type,h)=>({type,time:epoch+h*hour,data:{turn:1}})
  at(epoch+15*hour)
  await enter({...session,seq:3,readEvents:async()=>Object.freeze([e('turn/start',0),e('step/start',2),e('step/start',13)])})
  assert.equal(clock(options).deadline,epoch+37*hour)
})

test('timing, wrappers, context and tools are isolated to the wire projection',()=>{
  const data=persistentBody(Object.freeze(body),{time:epoch,deadline:epoch+24*hour})
  assert.equal(data.store,false);assert.deepEqual(data.reasoning,{effort:'disabled',context:'all_turns'})
  assert.equal(data.tools,body.tools);assert.equal(data.max_output_tokens,undefined)
  assert.equal(persistentBody(body,{time:epoch,deadline:epoch,explicitMax:true}).max_output_tokens,128000)
  assert.equal(data.input[0],input[0]);assert.equal(data.input[3],input[1]);assert.equal(input.length,2)
  const texts=data.input.map(i=>i.content[0]?.text)
  assert.match(texts[1],/^<persistent_mode>\n/);assert.match(texts[1],/wait_agent/)
  assert.doesNotMatch(JSON.stringify(persistentBody({...body,tools:[]},{time:epoch,deadline:epoch})),/wait_agent/)
  assert.match(texts[2],/The task deadline is 2026-12-28 00:00:00 UTC\./)
  assert.equal(texts[4],'<current_time_reminder>It is 2026-12-27 00:00:00 UTC.</current_time_reminder>')
  assert.doesNotMatch(JSON.stringify(data),/clock\.curr_time|update_up_next|send_message_to_user_async|codex_sleep|\{\{/)
})

test('compression retry retains preset, never injects it into review, other URLs or plain chat',async t=>{
  const {ctx,enter,events,clock}=setup();await enter()
  const seen=[],prev=globalThis.fetch
  globalThis.fetch=async (_,req)=>{
    seen.push(JSON.parse(req.body))
    return seen.length===1?new Response('unsupported context_management',{status:400}):new Response('ok')
  }
  t.after(()=>{globalThis.fetch=prev})
  installCompaction(ctx,{persistent:clock,reviewModel:'official',endpoint,enabled:true})
  async function send(o,url=endpoint){
    for await(const _ of events['llm/stream'](o,async function*(){
      const r=await fetch(url,{method:'POST',headers:{authorization:'test'},body:JSON.stringify(body)})
      await r.text();yield {type:'finish',reason:{kind:'stop'}}
    })){}
  }
  await send(options);await send({...options,purpose:'auto-review'});await send(options,endpoint+'2');await send({...options,reasoningEffort:'medium'})
  assert.deepEqual(seen.map(d=>d.reasoning?.effort),['disabled','disabled','low',undefined,'low'])
  assert.deepEqual(seen.map(d=>d.input.length),[5,5,2,2,2]);assert.equal(seen[2].model,'codex-auto-review')
  assert.ok(seen[0].context_management);assert.equal(seen[1].context_management,undefined)
})
