import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const home = mkdtempSync(join(tmpdir(), 'dsh-prompt-test-'))
process.env.DSH_HOME = home
delete process.env.DSH_CODEX_RESPONSES_URL
const {apply} = await import('../runtime.js')
const {snapshot} = await import('../catalog.js')
const source = join(home, 'input.json')
const run = (...args) => execFileSync(process.execPath, ['scripts/extract.mjs','--source',source,...args],
  {cwd:join(import.meta.dirname,'..'), encoding:'utf8', stdio:'pipe'})
function stage(label) {
  writeFileSync(source, JSON.stringify({account:'fake-private-marker',models:[{slug:'test-model',
    model_messages:{instructions_template:`You are Codex in ${label}. ` + 'Synthetic fixture. '.repeat(70)}}]}))
  return JSON.parse(run()).revision
}
test('offline first run, explicit import, live update, rollback and checksum recovery',async t=>{
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const handlers = new Map()
  apply({on:(name,fn)=>handlers.set(name,fn)}, {})
  assert.equal(handlers.has('llm/stream'),false)
  const render = async()=> (await handlers.get('system-prompt/assemble')({},
    {modelSelection:{provider:'newapi-codex',model:'test-model'}}, async()=>({sections:[]}))).sections
  assert.deepEqual(await render(),[])
  const original = stage('first')
  assert.throws(()=>run('--publish','wrong'))
  run('--publish',original)
  assert.doesNotMatch(readFileSync(snapshot,'utf8'),/fake-private-marker/)
  assert.match((await render())[0].text,/first/)
  run('--publish',stage('second'))
  assert.match((await render())[0].text,/second/)
  run('--rollback',original)
  assert.match((await render())[0].text,/first/)
  writeFileSync(snapshot,'{}')
  assert.match((await render())[0].text,/first/)
})
