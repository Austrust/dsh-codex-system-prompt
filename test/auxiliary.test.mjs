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
function setup(fn,config={}){
 let hook
 const requests=[]
 const ctx={on:(_,h)=>hook=h,llm:{stream(o){return hook(o,async function*(){requests.push(o);yield* fn(o,requests.length)})}}}
 installCompaction(ctx,{enabled:true,endpoint:'https://example.invalid',...config})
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
test('checkpoint subdivides oversized segments, rejects malformed images and bounds persistent failure',async()=>{
 const again=setup((o,n)=>n<3?fail('CONTEXT_WINDOW_EXCEEDED'):ok('merged'))
 const events=await again.run(checkpoint);assert.equal(events.at(-1).reason.kind,'stop')
 assert.ok(JSON.stringify(again.requests[2]).length<JSON.stringify(again.requests[1]).length)
 const reject=setup(()=>fail('CONTEXT_WINDOW_EXCEEDED'))
 await reject.run({...checkpoint,messages:[{role:'user',content:[{type:'image'}]},question]});assert.equal(reject.requests.length,1)
 const failure=await reject.run(checkpoint);assert.equal(failure.at(-1).reason.failure.code,'CONTEXT_WINDOW_EXCEEDED');assert.ok(reject.requests.length<10)
})
test('retains tool images and native file references in order after overflow and subdivision',async()=>{
 const image={type:'image',attachment:{attachmentId:'image-ref',width:180,height:180,bytes:7167}}
 const file={type:'file',attachment:{attachmentId:'file-ref',bytes:50,name:'a.txt'}}
 const messages=[msg('system','instructions'),{role:'tool',toolCallId:'icon',content:[image]},msg('user','中'.repeat(40000)),{role:'user',content:[file]},question]
 const {run,requests}=setup((o,n)=>n<=2?fail('CONTEXT_WINDOW_EXCEEDED'):ok('done'))
 assert.equal((await run({...checkpoint,messages})).at(-1).reason.kind,'stop')
 assert.equal(requests.length,4)
 assert.equal(requests[2].messages[1].content[1],image)
 assert.equal(requests[3].messages[1].content[1],file)
 assert.equal(requests[2].messages[1].content.length,2)
 assert.equal(requests[3].messages[1].content.length,2)
})
test('large history skips full replay, retries only the broken segment and excludes partial text',async()=>{
 const messages=[msg('user','x'.repeat(1800000)),question]
 const {run,requests}=setup((o,n)=>n===2?[{type:'text-delta',text:'partial',index:0},...fail('STREAM_CLOSED')]:ok(`done ${n}`))
 const result=await run({...checkpoint,messages})
 assert.equal(requests.length,7);assert.equal(result[1].text,'done 7')
 assert.deepEqual(requests[1].messages,requests[2].messages)
 assert.ok(requests.every(r=>!r.tools && !JSON.stringify(r.messages).includes('partial')))
})
test('twice interrupted native summary falls back only for splittable history',async()=>{
 const broken=fail('STREAM_CLOSED')
 const longRun=setup((o,n)=>n<=2?broken:ok('finished'))
 assert.equal((await longRun.run(checkpoint))[1].text,'finished')
 assert.equal(longRun.requests[2].tools,undefined)
 const shortRun=setup(()=>broken)
 const result=await shortRun.run({...checkpoint,messages:[msg('user','short'),question]})
 assert.equal(shortRun.requests.length,2)
 assert.equal(result.at(-1).reason.failure.code,'STREAM_CLOSED')
})
test('subscription, unknown models and ordinary calls never enter the gateway summary fallback',async()=>{
 for(const override of [{provider:'openai-codex'},{model:'unknown'},{purpose:undefined},{sessionId:undefined}]){
  const {run,requests}=setup(()=>fail('CONTEXT_WINDOW_EXCEEDED'))
  const o={...checkpoint,...override,messages:[msg('user','x'.repeat(1700000)),question]}
  const result=await run(o)
  assert.equal(requests.length,1);assert.equal(requests[0],o)
  assert.equal(result.at(-1).reason.failure.code,'CONTEXT_WINDOW_EXCEEDED')
 }
})
test('cancellation during the second segment never forwards a partial summary',async()=>{
 const controller=new AbortController()
 const {run,requests}=setup((o,n)=>{
  if(n===1)return fail('CONTEXT_WINDOW_EXCEEDED')
  if(n===3)controller.abort()
  return ok(`segment ${n}`)
 })
 await assert.rejects(run({...checkpoint,signal:controller.signal}),{name:'AbortError'})
 assert.equal(requests.length,3)
})
test('gateway 502 retries the current segment without repeating earlier work',async()=>{
 const error={type:'finish',reason:{kind:'error',failure:{code:'PI_AI_ERROR',message:'newapi-codex API error (502): bad_response_status_code'}}}
 const {run,requests}=setup((o,n)=>n===1?fail('CONTEXT_WINDOW_EXCEEDED'):n===3?[error]:ok(`done ${n}`))
 const result=await run(checkpoint)
 assert.deepEqual(requests[2],requests[3]);assert.equal(requests[2].reasoningEffort,'low')
 assert.ok(requests[3].messages[1].content[0].text.includes('done 2'))
 assert.equal(result.at(-1).reason.kind,'stop')
})
test('custom models keep their own reasoning defaults and progress contains only counters and state',async()=>{
 const progress=[]
 const {run,requests}=setup((o,n)=>n===1?fail('CONTEXT_WINDOW_EXCEEDED'):ok('private summary'),{
  models:['custom'],onSummary:s=>progress.push(s)
 })
 await run({...checkpoint,model:'custom',messages:[msg('user','private input'),question]})
 assert.ok(!('reasoningEffort' in requests[1]))
 assert.deepEqual(progress.at(-1),{state:'complete',large:false,calls:1,completed:1,remaining:0})
 assert.ok(!JSON.stringify(progress).includes('private'))
})
