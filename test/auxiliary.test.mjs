import test from 'node:test'
import assert from 'node:assert/strict'
import {installCompaction} from '../compaction.js'
import {reportRequest} from '../auxiliary.js'
const msg=(role,text)=>({role,content:[{type:'text',text}]})
const question=msg('user','period, style and previous report')
const base={provider:'newapi-codex',model:'gpt-6.3-astra',sessionId:'demo',purpose:'timeline-report',maxTokens:4096}
const long={...base,messages:[msg('system','instructions'),msg('user','old'.repeat(300000)),msg('tool','中'.repeat(90000)),msg('assistant','current result'),question]}
const report=JSON.stringify({progress:['报告完成'],uncertainties:[],userActions:[]})
const ok=(text=report)=>[{type:'block-end',index:0,block:{type:'text',text}},{type:'usage',usage:{inputTokens:20,outputTokens:4}},{type:'finish',reason:{kind:'stop'},replayState:{response:{large:'x'.repeat(80000)}}}]
const fail=code=>[{type:'finish',reason:{kind:'error',failure:{code,message:code}}}]
function setup(fn){
 let hook
 const requests=[]
 const ctx={on:(_,h)=>hook=h,llm:{stream(o){return hook(o,async function*(){requests.push(o);yield* fn(o,requests.length)})}}}
 installCompaction(ctx,{enabled:true,endpoint:'https://example.invalid'})
 return {requests,run:o=>Array.fromAsync(ctx.llm.stream(o))}
}
test('large Timeline history is bounded, preserves the report prompt, strips replay and reasoning',async()=>{
 const {run,requests}=setup(()=>[{type:'reasoning-delta',index:1,text:'x'.repeat(80000)},...ok()])
 const events=await run(long)
 assert.equal(requests.length,1);assert.equal(requests[0].messages.at(-1),question)
 assert.ok(JSON.stringify(requests).includes('current result'));assert.ok(Buffer.byteLength(JSON.stringify(requests))<160*1024)
 assert.ok(!JSON.stringify(requests).includes('\uFFFD'))
 assert.equal(events.at(-1).reason.kind,'stop');assert.equal(events[1].text,report)
 assert.ok(Buffer.byteLength(JSON.stringify(events))<1000);assert.equal(long.messages.length,5)
})
test('Timeline short histories, repairs and rollups stay intact',()=>{
 for(const messages of [[question],[msg('user','a'),question]]){const o={...base,messages};assert.equal(reportRequest(o),o)}
})
test('Timeline retries overflow, excessive text and truncation with smaller evidence exactly once',async()=>{
 for(const first of [fail('CONTEXT_WINDOW_EXCEEDED'),ok('x'.repeat(66000)),[{type:'finish',reason:{kind:'max-tokens'}}]]){
  const {run,requests}=setup((o,n)=>n===1?first:ok());const result=await run({...long,messages:[...long.messages.slice(0,-1),...Array.from({length:40},()=>msg('tool','多'.repeat(3000))),question]})
  assert.equal(result[1].text,report);assert.equal(requests.length,2);assert.ok(JSON.stringify(requests[1]).length<JSON.stringify(requests[0]).length)
 }
 const {run,requests}=setup(()=>fail('CONTEXT_WINDOW_EXCEEDED'));const result=await run(long)
 assert.equal(requests.length,2);assert.equal(result.at(-1).reason.failure.code,'CONTEXT_WINDOW_EXCEEDED')
})
test('Timeline reports real failures and rejects tools without a retry',async()=>{
 for(const chunks of [fail('AUTH_ERROR'),[{type:'block-start',index:0,blockType:'tool-call'}]]){
  const {run,requests}=setup(()=>chunks);const result=await run(long);assert.equal(requests.length,1);assert.equal(result.at(-1).reason.kind,'error')
 }
})
const checkpoint={...long,purpose:'compaction',maxTokens:65536,tools:[{name:'inspect'}],toolHistory:{tools:[]}}
test('checkpoint overflow summarizes every text byte and commits only the final result',async()=>{
 const {run,requests}=setup((o,n)=>n===1?fail('CONTEXT_WINDOW_EXCEEDED'):ok(`summary ${n}`))
 const events=await run(checkpoint)
 assert.ok(requests.length>3);assert.equal(events.at(-1).reason.kind,'stop')
 let source=''
 for(const [i,r] of requests.slice(1).entries()){
  assert.equal(r.messages[0],long.messages[0]);assert.equal(r.messages.at(-1),question)
  assert.equal(r.tools,undefined);assert.equal(r.toolHistory,undefined)
  const {priorCheckpoint,transcript}=JSON.parse(r.messages[1].content[0].text.split('\n')[1])
  assert.equal(priorCheckpoint,i?`summary ${i+1}`:'');source+=transcript
 }
 assert.deepEqual(source.trimEnd().split('\n').map(x=>JSON.parse(x).content[0]),long.messages.slice(1,-1).map(m=>m.content[0].text))
 assert.equal(events[1].text,`summary ${requests.length}`)
 assert.equal(events.at(-2).usage.inputTokens,(requests.length-1)*20)
})
test('checkpoint retries a closed stream once, never appends partial output on failure or cancellation',async()=>{
 const partial=[{type:'text-delta',text:'incomplete',index:0},...fail('STREAM_CLOSED')]
 const retry=setup((o,n)=>n===1?partial:ok('complete'))
 assert.equal((await retry.run(checkpoint))[1].text,'complete');assert.equal(retry.requests.length,2)
 const error=setup((o,n)=>n===1?fail('CONTEXT_WINDOW_EXCEEDED'):n===2?ok('partial'):fail('AUTH_ERROR'))
 const events=await error.run(checkpoint);assert.equal(events.at(-1).reason.failure.code,'AUTH_ERROR');assert.ok(!events.some(x=>x.type==='text-delta'))
 const abort=new AbortController();const stop=setup(()=>{abort.abort();return fail('CONTEXT_WINDOW_EXCEEDED')})
 await assert.rejects(stop.run({...checkpoint,signal:abort.signal}),{name:'AbortError'});assert.equal(stop.requests.length,1)
})
test('checkpoint subdivides oversized segments, leaves images for DSH offload and bounds persistent failure',async()=>{
 const again=setup((o,n)=>n<3?fail('CONTEXT_WINDOW_EXCEEDED'):ok('merged'))
 const events=await again.run(checkpoint);assert.equal(events.at(-1).reason.kind,'stop')
 assert.ok(JSON.stringify(again.requests[2]).length<JSON.stringify(again.requests[1]).length)
 const reject=setup(()=>fail('CONTEXT_WINDOW_EXCEEDED'))
 await reject.run({...checkpoint,messages:[{role:'user',content:[{type:'image'}]},question]});assert.equal(reject.requests.length,1)
 const failure=await reject.run(checkpoint);assert.equal(failure.at(-1).reason.failure.code,'CONTEXT_WINDOW_EXCEEDED');assert.ok(reject.requests.length<10)
})
