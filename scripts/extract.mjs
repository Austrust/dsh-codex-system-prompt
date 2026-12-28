import { existsSync } from 'node:fs'
import { json } from 'node:stream/consumers'
import { parseArgs } from 'node:util'
import { atomicWrite, catalogFiles, catalogTemplates, differences, hash, readCatalog, readSnapshot, revision, snapshot } from '../catalog.js'
import { sanitizeTemplate } from '../index.js'

const { values } = parseArgs({ options: {
  source: { type: 'string' }, publish: { type: 'string' }, preview: { type: 'string' },
  raw: { type: 'boolean' }, rollback: { type: 'string' }, active: { type: 'boolean' },
} })
const previous = snapshot + '.previous'
const active = existsSync(snapshot) ? readSnapshot() : null
const tools = new Set(['ask_user_question', 'edit', 'write', 'glob', 'grep', 'skill'])
if ([values.publish, values.rollback, values.preview].filter(x => x !== undefined).length > 1) throw new Error('Choose one action')
if (values.rollback !== undefined) {
  const backup = readSnapshot(previous)
  if (backup.revision !== values.rollback) throw new Error(`Expected rollback revision ${backup.revision}`)
  atomicWrite(snapshot, backup)
  console.log('Restored', backup.revision)
} else {
  const file = values.source ?? catalogFiles()[0]
  if (!values.active && !file) throw new Error('Provide --source <official catalog JSON>')
  const candidate = values.active ? readSnapshot().models
    : file === '-' ? catalogTemplates(await json(process.stdin)) : readCatalog(file)
  const models = { ...active?.models, ...candidate }
  const digest = revision(models)
  for (const [id, raw] of Object.entries(models)) {
    const text = sanitizeTemplate(raw, tools)
    if (!/^You are Codex\b/.test(text) || text.length < 1000 || /functions\.\w+|\{\{|\b(exec_command|apply_patch|tool_search|codex_apps|plugin_management|skills\.read|skills\.list)\b/.test(text)) {
      throw new Error(`Review incompatible template for ${id} before publication`)
    }
  }
  if (values.preview !== undefined) {
    if (!Object.hasOwn(candidate, values.preview)) throw new Error('Missing model')
    const raw = candidate[values.preview]
    process.stdout.write(values.raw ? raw : sanitizeTemplate(raw, tools))
  } else {
    console.log(JSON.stringify({ revision: digest, active: active?.revision, previous: existsSync(previous) ? readSnapshot(previous).revision : null,
      ...differences(active?.models ?? {}, candidate), hashes: Object.fromEntries(Object.entries(candidate).map(([id, raw]) => [id, hash(raw)])) }, null, 2))
    if (values.publish !== undefined) {
      if (values.publish !== digest) throw new Error('Review the current revision before publishing')
      if (digest !== active?.revision) {
        if (active) atomicWrite(previous, active)
        atomicWrite(snapshot, { version: 1, publishedAt: new Date().toISOString(), revision: digest, models })
        console.log('Published', readSnapshot().revision)
      }
    }
  }
}
