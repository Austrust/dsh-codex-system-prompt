import {test} from 'node:test'
import assert from 'node:assert/strict'
import {guardedFetch} from '../overload.js'
const busy = {type:'error',error:{message:'Our servers are currently overloaded. Please try again later.'}}
const stream = events=>new Response(events.map(e=>'data: '+JSON.stringify(e)+'\r\n\r\n').join(''),{headers:{'Content-Type':'text/event-stream'}})
test('retry exactly once on pre-output overload preserving body and credential',async()=>{
 const init={body:'example',headers:{authorization:'example'}};let count=0
 const res=await guardedFetch(async (u,o)=>{assert.equal(o,init);count++;return stream([{type:'response.created'},busy])},'dummy',init,null,async()=>{})
 assert.equal(count,2);assert.match(await res.text(),/overloaded/)
})
test('keep text, tool output, unrecognized events and unrelated errors unchanged',async()=>{
 for(const type of ['response.output_text.delta','response.function_call_arguments.delta','response.output_item.added','other','error']){
  let count=0;const events=[{type},busy];const res=await guardedFetch(async()=>{count++;return stream(events)},'dummy',{},null,async()=>{});assert.equal(count,1);assert.equal(await res.text(),await stream(events).text())
 }
})
test('abort during delay prevents another call',async()=>{
 const c=new AbortController();let count=0
 await assert.rejects(guardedFetch(async()=>{count++;return stream([busy])},'dummy',{},c.signal,async()=>c.abort()),{name:'AbortError'});assert.equal(count,1)
})
