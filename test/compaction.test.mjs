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
function setup(t,settings=config){
 let hook
 installCompaction({on:(_,h)=>hook=h},settings)
 const old=globalThis.fetch, seen=[]
 const fake=async(url,init)=>{
  const payload=JSON.parse(init.body);seen.push(payload)
  if(payload.reject && payload.context_management)return new Response('invalid_encrypted_content',{status:400})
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
 await run(o,{...b,reject:true});assert.deepEqual(seen.at(-1).input,b.input);assert.equal(seen.at(-1).context_management,undefined);assert.equal(seen.at(-1).reasoning.effort,'low')
 replayState.response.newapiCodexCompactionV1.items[0].encrypted_content='changed';await run(o,b);assert.deepEqual(seen.at(-1).input,b.input)
})
test('incomplete streams do not save, thresholds reserve output',async t=>{
 const {run}=setup(t);assert.deepEqual(await run(opts,{...body,partial:true}),{response:{kind:'pi-ai'}})
 assert.equal(thresholdFor(config,model),100000);assert.equal(thresholdFor({...config,contextWindows:{[model]:128000}},model,8192),54272)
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
