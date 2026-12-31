import test from 'node:test'
import assert from 'node:assert/strict'
import {installCompaction,thresholdFor} from '../compaction.js'
import {apply} from '../runtime.js'
const endpoint='https://example.invalid/v1/responses'
const config={endpoint,enabled:true,threshold:100000,reviewModel:'official'}
const model='gpt-6.3-astra', provider='newapi-codex'
const opts={model,provider,sessionId:'a',messages:[{role:'user',content:'test'}]}
const body={model,input:[{role:'developer',content:'dev'},{role:'user',content:'test'}],stream:true,reasoning:{effort:'none'}}
const cp={type:'compaction',encrypted_content:'opaque'}
const block={type:'text',text:'OK'}
const done={type:'response.completed',response:{status:'completed'}}
const encode=e=>`data: ${JSON.stringify(e)}\n\n`
const sse=encode({type:'response.output_item.done',item:cp})+encode(done)
function setup(t,settings=config,record){
 let hook
  installCompaction({on:(_,h)=>hook=h},settings,record)
 const old=globalThis.fetch, seen=[]
 const fake=async(url,init)=>{
  const payload=JSON.parse(init.body);seen.push(payload)
   if(payload.reject && (payload.context_management || payload.input.some(x=>x.type==='compaction')))return new Response('invalid_encrypted_content',{status:400})
  const bytes=new TextEncoder().encode(payload.partial?sse.split('data: ')[1]:sse)
  return new Response(new ReadableStream({start(c){c.enqueue(bytes.slice(0,10));c.enqueue(bytes.slice(10));c.close()}}))
 }
 globalThis.fetch=fake;t.after(()=>{globalThis.fetch=old})
 async function run(o=opts,b=body,auth='a',url=endpoint){
  let finish
  for await(const event of hook(Object.freeze(o),async function*(){
   const r=await fetch(url,{method:'POST',headers:{authorization:auth},body:JSON.stringify(b)})
   const text=await r.text();if(!b.partial)assert.equal(text,sse)
   yield {type:'block-end',index:0,block}
   yield {type:'finish',reason:{kind:'stop'},replayState:{response:{kind:'pi-ai'}}}
  }))finish=event
  return finish.replayState
 }
 return {seen,run,fake}
}
test('review requests keep review policy and omit compaction, main keeps medium',async t=>{
 const {seen,run,fake}=setup(t)
 await Promise.all([run({...opts,purpose:'auto-review'}),run(opts,{...body,reasoning:{effort:'medium'}}),run({...opts,provider:'openai-codex'}),run(opts,body,'a',endpoint+'-other')])
 assert.deepEqual(seen.map(x=>x.reasoning.effort),['low','medium','none','none'])
 assert.deepEqual(seen.map(x=>!!x.context_management),[false,true,false,false]);assert.equal(globalThis.fetch,fake)
})
test('checkpoint projection preserves developer, rejects session, key and history changes',async t=>{
 const {seen,run}=setup(t);const replayState=await run()
 const messages=[...opts.messages,{role:'assistant',content:[block],source:{replayState}},{role:'user',content:'next'}]
 const o={...opts,messages},b={...body,input:[...body.input,{role:'assistant',content:'OK'},{role:'user',content:'next'}]}
 await run(o,b);assert.deepEqual(seen.at(-1).input,[body.input[0],cp,b.input.at(-1)])
 for(const [a,k] of [[{...o,sessionId:'b'},'a'],[o,'other'],[{...o,messages:[{role:'user',content:'edit'},...messages.slice(1)]},'a']]){
  await run(a,b,k);assert.deepEqual(seen.at(-1).input,b.input)
 }
  await run(o,{...b,reject:true});assert.deepEqual(seen.at(-1).input,b.input);assert.equal(seen.at(-1).context_management,undefined);assert.equal(seen.at(-1).reasoning.effort,'medium')
 replayState.response.newapiCodexCompactionV1.items[0].encrypted_content='changed';await run(o,b);assert.deepEqual(seen.at(-1).input,b.input)
})
test('Persistent checkpoints are isolated in both directions and refresh time after projection',async t=>{
  const stats=[]
  let time=0
  const persistent=o=>o.reasoningEffort==='persistent'?{time,deadline:86400000}:undefined
  const {seen,run}=setup(t,{...config,persistent},s=>stats.push(s))
  const active={...opts,reasoningEffort:'persistent'}
  const b={...body,input:[...body.input,{role:'assistant',content:'OK'},{role:'user',content:'next'}]}
  for (const [from,to] of [[active,opts],[opts,active]]) {
    const replayState=await run(from)
    const messages=[...opts.messages,{role:'assistant',content:[block],source:{replayState}},{role:'user',content:'next'}]
    time=3600000
    await run({...to,messages},b)
    assert.equal(stats.at(-1).reused,false)
    assert.ok(!seen.at(-1).input.some(i=>i.type==='compaction'))
    await run({...from,messages},b)
    const sent=seen.at(-1).input
    assert.equal(stats.at(-1).reused,true)
    assert.equal(stats.at(-1).sent,sent.length)
    assert.ok(sent.some(i=>i.type==='compaction'))
    if (from===active) {
      assert.equal(stats.at(-1).preset,'persistent')
      assert.equal(stats.at(-1).effort,'disabled')
      assert.match(sent.at(-1).content[0].text,/01:00:00 UTC/)
    }
  }
})
test('DSH summaries reuse only their own verified prefix and never request or save a nested checkpoint',async t=>{
 const {seen,run}=setup(t)
 const last={role:'user',content:'summarize this range'}
 const b={...body,input:[...body.input,{role:'assistant',content:'OK'},last]}
 for(const [sessionId,id] of [['a',model],['b','gpt-6.2-sol']]){
  const request={...b,model:id}
  const replayState=await run({...opts,sessionId,model:id},{...body,model:id})
  const messages=[...opts.messages,{role:'assistant',content:[block],source:{replayState}},last]
  const o={...opts,sessionId,model:id,messages,purpose:'compaction'}
  const result=await run(o,request)
  assert.deepEqual(seen.at(-1).input,[body.input[0],cp,last])
  assert.equal(seen.at(-1).context_management,undefined)
  assert.deepEqual(result,{response:{kind:'pi-ai'}})
  for(const delta of [{purpose:'title'},{purpose:'timeline-report'},{sessionId:'elsewhere'},{sessionId:undefined},{messages:[{role:'user',content:'edited'},...messages.slice(1)]}]){
   await run({...o,...delta},request);assert.deepEqual(seen.at(-1).input,b.input)
  }
  await run(o,request,'changed'); assert.deepEqual(seen.at(-1).input,b.input)
  await run(o,{...request,tools:[{name:'changed'}]});assert.deepEqual(seen.at(-1).input,b.input)
  const start=seen.length
  await run(o,{...request,reject:true})
  assert.deepEqual(seen.slice(start).map(x=>x.input),[[body.input[0],cp,last],b.input])
 }
})
test('after pruning, summaries keep the edited tail and use an earlier matching prefix',async t=>{
 const {seen,run}=setup(t)
 const first=await run()
 const saved=state=>({role:'assistant',content:[block],source:{replayState:state}})
 const answer={role:'assistant',content:'OK'},old={role:'user',content:'old'}
 const second=await run({...opts,messages:[...opts.messages,saved(first),old]},
  {...body,input:[...body.input,answer,old]})
 const edited={role:'user',content:'pruned'},last={role:'user',content:'summarize'}
 const o={...opts,purpose:'compaction',messages:[...opts.messages,saved(first),edited,saved(second),last]}
 const b={...body,input:[...body.input,answer,edited,answer,last]}
 await run(o,b);assert.deepEqual(seen.at(-1).input,[body.input[0],cp,edited,answer,last])
  await run({...o,purpose:undefined},b);assert.deepEqual(seen.at(-1).input,[body.input[0],cp,edited,answer,last])
 first.response.newapiCodexCompactionV1.time=0
 await run(o,b);assert.deepEqual(seen.at(-1).input,b.input)
})
test('a summary never splits a tool pair or borrows a checkpoint outside the range',async t=>{
 const {seen,run}=setup(t)
 const replayState=await run()
 const last={role:'user',content:'summarize'},answer={role:'assistant',content:'OK'}
 const o={...opts,purpose:'compaction',messages:[...opts.messages,{role:'assistant',content:[block],source:{replayState}},last]}
 const call={type:'function_call',call_id:'pair'},output={type:'function_call_output',call_id:'pair',output:'retained'}
 const b={...body,input:[...body.input,answer,output,last]}
 await run(o,b);assert.deepEqual(seen.at(-1).input,b.input)
 await run(o,{...body,input:[...body.input,answer,{role:'user',content:'next'},call,output,last]})
 assert.deepEqual(seen.at(-1).input,[body.input[0],cp,{role:'user',content:'next'},call,output,last])
 await run({...o,messages:[...opts.messages,last]},{...body,input:[...body.input,last]})
 assert.deepEqual(seen.at(-1).input,[...body.input,last]);assert.equal(seen.at(-1).context_management,undefined)
})
test('incomplete streams do not save, thresholds reserve output',async t=>{
 const {run}=setup(t);assert.deepEqual(await run(opts,{...body,partial:true}),{response:{kind:'pi-ai'}})
 assert.equal(thresholdFor(config,model),100000);assert.equal(thresholdFor({...config,contextWindows:{[model]:128000}},model,8192),54272)
})
test('Codex standard window uses gateway ceilings, configured cap and routed output reservation',()=>{
 const windows={contextWindows:{[model]:272000,'gpt-6.2-sol':256000},effectivePercent:95}
 assert.equal(thresholdFor(windows,model),192864)
 assert.equal(thresholdFor(windows,'gpt-6.2-sol'),177664)
 assert.equal(thresholdFor(windows,model,65536),127328)
 assert.equal(thresholdFor({...windows,threshold:100000},model),100000)
 assert.equal(thresholdFor(windows,model,195000),null)
 assert.equal(thresholdFor(windows,model,-1),null)
 assert.equal(thresholdFor(windows,'unknown'),100000)
})
test('pi-ai generated output ceiling is distinct from an explicit DSH reservation',async t=>{
 const {run,seen}=setup(t,{endpoint,enabled:true,contextWindows:{[model]:272000},effectivePercent:95})
 for(const [maxTokens,limit] of [[undefined,192864],[8192,184672],[65536,127328]]){
  await run({...opts,maxTokens},{...body,max_output_tokens:128000})
  assert.equal(seen.at(-1).context_management[0].compact_threshold,limit)
  assert.equal(seen.at(-1).max_output_tokens,128000)
 }
})
test('Codex request defaults, explicit choices, cache and private diagnostic boundary',async t=>{
 const stats=[];const {run,seen}=setup(t,config,item=>stats.push(item))
 const base={...body,tools:[{name:'read'}],include:['other'],temperature:0.4,prompt_cache_key:'private key',store:false}
 const replayState=await run(opts,base)
 const request=seen.at(-1)
 assert.deepEqual(request.reasoning,{effort:'medium',summary:'auto'})
 assert.deepEqual(request.include,['other','reasoning.encrypted_content'])
 assert.equal(request.temperature,undefined);assert.equal(request.text.verbosity,'low')
 assert.equal(request.parallel_tool_calls,true);assert.equal(request.tool_choice,'auto')
 assert.equal(request.prompt_cache_key,base.prompt_cache_key);assert.equal(request.store,false)
 const last={role:'user',content:'private input'}
 await run({...opts,messages:[...opts.messages,{role:'assistant',content:[block],source:{replayState}},last]},
  {...base,input:[...base.input,{role:'assistant',content:'OK'},last]})
 assert.equal(stats[0].saved,true);assert.equal(stats[1].reused,true)
 assert.doesNotMatch(JSON.stringify(stats),/private|opaque|authorization/)
 await run({...opts,model:'gpt-6.2-sol'},{...base,model:'gpt-6.2-sol',reasoning:undefined})
 assert.equal(seen.at(-1).reasoning.effort,'low')
 const explicit={...base,reasoning:{effort:'xhigh',summary:'concise'},parallel_tool_calls:false,tool_choice:'required',text:{format:{type:'json_object'},verbosity:'high'}}
 await run(opts,explicit)
 for(const name of ['text','reasoning','parallel_tool_calls','tool_choice'])assert.deepEqual(seen.at(-1)[name],explicit[name])
 await run({...opts,purpose:'title'},explicit);assert.deepEqual(seen.at(-1),explicit)
 await run({...opts,provider:'openai-codex'},base);assert.deepEqual(seen.at(-1),base)
})
test('subscription and gateway use identical templates and keep tools',async()=>{
 let hook
 for(const id of [model,'gpt-6.2-sol']){
 apply({on:(event,f)=>{if(event==='system-prompt/assemble')hook=f}},{writeStatus:false,templateSource:'file',templateFile:new URL('./fixture.md',import.meta.url),model:id})
 const render=provider=>hook({}, {modelSelection:{provider,model:id}},async()=>({sections:[{name:'tool:read',text:'Read files'}]}))
 const a=await render(provider);assert.equal(a.sections[0].name,'codex:instructions');assert.deepEqual(a,await render('openai-codex'));assert.equal(a.sections[1].name,'tool:read')
 }
})
test('only DSH auto-review selects the official reviewer, preserving policy and pending tool input',async t=>{
 const {run,seen}=setup(t)
 for(const id of [model,'gpt-6.2-sol']){
  const b={...body,model:id,temperature:0,text:{verbosity:'low'},service_tier:'priority',reasoning:{effort:'medium'},context_management:[{type:'compaction'}]}
  await run({...opts,model:id,purpose:'auto-review'},b)
  const x=seen.at(-1);assert.equal(x.model,'codex-auto-review');assert.equal(x.reasoning.effort,'low');assert.deepEqual(x.input,b.input)
  for(const field of ['temperature','text','service_tier','context_management'])assert.ok(!(field in x))
  await run({...opts,model:id,purpose:'title'},b);assert.deepEqual(seen.at(-1),b)
  await run({...opts,model:id},{...b,input:[{role:'user',content:'auto-review'}]});assert.equal(seen.at(-1).model,id)
 }
})
test('session reviewer option retains original model and low compatibility',async t=>{
  const {run,seen}=setup(t,{...config,reviewModel:'session'})
  await run({...opts,purpose:'auto-review'});assert.equal(seen[0].model,model);assert.equal(seen[0].reasoning.effort,'low')
})
test('custom gateway allowlist enables compression without imposing Astra defaults',async t=>{
  const {run,seen}=setup(t,{...config,models:['custom']})
  await run();assert.deepEqual(seen[0],body)
  const custom={...body,model:'custom',temperature:0.1,reasoning:{effort:'high'}}
  await run({...opts,model:'custom'},custom)
  const {context_management,...forwarded}=seen[1]
  assert.deepEqual(forwarded,custom);assert.equal(context_management[0].compact_threshold,100000)
})
