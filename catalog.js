import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

export const dshHome = () => process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
export const snapshot = join(dshHome(), 'state', 'dsh-codex-system-prompt', 'models.json')
export const hash = text => createHash('sha256').update(text).digest('hex')

export function atomicWrite(path, data) {
  mkdirSync(dirname(path), {recursive:true, mode:0o700})
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}

export function signature(file) {
  const stat = statSync(file, { throwIfNoEntry: false })
  return stat && `${stat.ino}-${stat.size}-${stat.mtimeMs}`
}

export function catalogFiles(home = dshHome()) {
  const dir = join(home, 'state', 'codex-subscription', 'model-catalog')
  try {
    return readdirSync(dir).filter(name => name.endsWith('.json'))
      .map(name => join(dir, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  } catch {
    return []
  }
}

export function readCatalog(file) {
  return catalogTemplates(JSON.parse(readFileSync(file, 'utf8')))
}

// Only copy the model identifier and official instructions, never account metadata.
export function catalogTemplates(data) {
  const entries = new Map()
  for (const model of (data.rawCatalog ?? data).models) {
    const text = model.model_messages?.instructions_template
    if (!/^[a-z0-9][a-z0-9._-]+$/i.test(model.slug) || typeof text !== 'string' || !text.trim()) continue
    if (entries.has(model.slug)) throw new Error(`Duplicate model: ${model.slug}`)
    entries.set(model.slug, text)
  }
  if (!entries.size) throw new Error('No instructions_template in catalog')
  return Object.fromEntries(entries)
}

export function revision(models) {
  return hash(JSON.stringify(Object.entries(models).sort(([a], [b]) => a.localeCompare(b, 'en'))))
}

export function readSnapshot(file = snapshot) {
  const data = JSON.parse(readFileSync(file, 'utf8'))
  if (data.version !== 1 || !Object.keys(data.models).length || data.revision !== revision(data.models)) {
    throw new Error('Invalid Codex snapshot or checksum')
  }
  return data
}

export function differences(active, candidate) {
  return {
    added: Object.keys(candidate).filter(key => !Object.hasOwn(active, key)),
    changed: Object.keys(candidate).filter(key => Object.hasOwn(active, key) && active[key] !== candidate[key]),
    retained: Object.keys(active).filter(key => !Object.hasOwn(candidate, key)),
  }
}
