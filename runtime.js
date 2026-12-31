import { installCompaction, thresholdFor } from './compaction.js'
import { astra, installPersistent } from './persistent.js'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWrite, catalogFiles, differences, dshHome, hash, readCatalog, readSnapshot, signature, snapshot } from './catalog.js'

export { dshHome }
export const name = 'codex-system-prompt'
export const inject = ['systemPrompt', 'tools', 'llm']
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
export const DEFAULTS = {
  providers: ['openai-codex', 'newapi-codex'], mode: 'hybrid', templateSource: 'auto', templateFile: '',
  model: 'gpt-6.2-sol', dropSections: [], writeStatus: true, persistent: true,
}
export const HYBRID_DROP_DEFAULT = ['harness:identity', 'deployment:persona-prefix', 'deployment:persona-suffix']
export const CODEX_SECTION = 'codex:instructions'

// Skip only the incompatible heading and its children. Later sibling sections survive.
export function sanitizeTemplate(raw, tools = new Set(['skill'])) {
  const lines = []
  let skippedDepth = 0
  for (let line of String(raw ?? '').replaceAll('\r\n', '\n').split('\n')) {
    const heading = /^(#+) (.+)$/.exec(line)
    if (heading && heading[1].length <= skippedDepth) skippedDepth = 0
    if (skippedDepth) continue
    if (heading && (/^(Other instructions:?|How to use skills|Plugins and Apps|Apps \(Connectors\)|Plugins|Plugin Management and Suggestions)$/i.test(heading[2]) ||
      (heading[2] === 'Using skills' && !tools.has('skill')))) {
      skippedDepth = heading[1].length
      continue
    }
    if (/functions\.(send_message_to_user|send_user_message|request_user_input)_async/.test(line)) {
      line = tools.has('ask_user_question')
        ? 'Use `ask_user_question` when clarification or approval is necessary. Bundle related questions and prefer concise choices. A skipped question is not approval.'
        : 'Ask the user directly when clarification or approval is necessary. Silence is not approval.'
    } else if (/functions\.exec\b|exec_command|Promise\.allSettled/.test(line)) {
      continue
    } else if (/^Use `apply_patch`/.test(line)) {
      const edits = ['edit', 'write'].filter(tool => tools.has(tool))
      line = edits.length ? `Use ${edits.join(' and ')} for file changes according to their schemas.` : 'Use available file editing tools for file changes.'
    } else if (/^- (?:Use |Do not use Python .*)`apply_patch`/.test(line)) {
      const edits = ['edit', 'write'].filter(tool => tools.has(tool))
      line = line.replaceAll('`apply_patch`', edits.join(' or ') || 'an available file editing tool')
    } else if (line.includes('`rg --files`')) {
      line = tools.has('grep') && tools.has('glob') ? '- Search contents with grep and paths with glob.' : '- Use available search tools.'
    }
    lines.push(line.replace(/listed in the [“"]## Skills[”"] section under [“"]### Available skills[”"]/g,
      'listed in the `<available_skills>` catalog delivered with this conversation').replace(/\{\{[^}]*\}\}/g, ''))
  }
  return lines.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() + '\n'
}

export function readCatalogTemplates(home = dshHome()) {
  for (const file of catalogFiles(home)) {
    try {
      const byModel = Object.fromEntries(Object.entries(readCatalog(file)).map(([id, raw]) => [id, sanitizeTemplate(raw, new Set(['skill']))]))
      return { file, byModel }
    } catch { /* A cache may be mid-refresh. */ }
  }
  return null
}

export function loadTemplateSet(options = {}) {
  const { templateSource, templateFile, model } = { ...DEFAULTS, ...options }
  if (templateSource === 'file') {
    const path = templateFile
    if (!path) throw new Error('Missing templateFile')
    const raw = readFileSync(path, 'utf8')
    return { source: templateSource, byModel: {}, fallback: sanitizeTemplate(raw), raw: { [model]: raw }, revision: hash(raw) }
  }
  // Explicit catalog mode is for inspection. The default always uses a published file.
  const data = templateSource === 'catalog' ? { models: readCatalog(catalogFiles()[0]) } : readSnapshot()
  const byModel = Object.fromEntries(Object.entries(data.models).map(([id, text]) => [id, sanitizeTemplate(text, new Set(['skill']))]))
  return { source: templateSource === 'catalog' ? 'catalog' : 'snapshot', raw: data.models,
    revision: data.revision, byModel, fallback: byModel[model] }
}

export function providerOf(context) {
  try { return context?.modelSelection?.provider ?? context?.agent?.options?.provider } catch { return undefined }
}

export function transformAssembly(assembly, { text, mode, dropSections }) {
  const section = { name: CODEX_SECTION, order: -2000, text, interpolate: false }
  if (mode === 'replace') return { ...assembly, sections: [section] }
  const kept = assembly.sections.filter(item => item.name !== CODEX_SECTION && !dropSections.has(item.name) &&
    (typeof item.text !== 'string' || (item.text.trim() && item.text.trim() !== text.trim())))
  // Respect another plugin's complete Codex prefix instead of stacking two identities.
  if (kept.some(item => /^You are Codex\b/.test(item.text?.trimStart()))) return { ...assembly, sections: kept }
  return { ...assembly, sections: [section, ...kept] }
}

function visibleTools(ctx, context) {
  try {
    const declared = context.toolStep?.declarations
    const tools = Array.isArray(declared) ? declared : ctx.tools?.getAll?.(context.scope)
    return new Set(tools?.map(tool => tool.name) ?? [])
  } catch { return new Set() }
}

export function apply(ctx, config) {
  const settings = { ...DEFAULTS, ...config }
  const dir = join(dshHome(), 'cache', 'dsh-codex-system-prompt')
  const cloud = settings.cloudCompaction
  const thresholds = Object.fromEntries(Object.keys(cloud?.contextWindows ?? {}).map(id => [id, thresholdFor(cloud,id,0)]))
  const endpoint = settings.cloudCompaction?.endpoint || process.env.DSH_CODEX_RESPONSES_URL?.trim()
  let persistent
  if (endpoint) {
    const url = new URL(endpoint)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/responses')) {
      throw new Error('Expected an exact Responses endpoint without credentials, query or fragment')
    }
    if (settings.persistent && settings.providers.includes('newapi-codex') &&
        (cloud?.models == null || cloud.models.includes(astra))) {
      persistent = installPersistent(ctx)
    }
    const totals = {requests:0, saved:0, reused:0, fallback:0}
    const onSummary=settings.writeStatus ? stats=>{
      try {
        atomicWrite(join(dir,'summary.json'), {version,updatedAt:new Date().toISOString(),...stats})
      } catch { /* Diagnostics must never block a request. */ }
    } : undefined
    installCompaction(ctx, {...cloud, persistent, endpoint:url.href, reviewModel:settings.reviewModel,onSummary}, settings.writeStatus ? last => {
      totals.requests++
      for (const field of ['saved','reused','fallback']) if (last[field]) totals[field]++
      atomicWrite(join(dir,'gateway.json'), {version, updatedAt:new Date().toISOString(), totals, last})
    } : undefined)
  }
  const dropSections = new Set([...HYBRID_DROP_DEFAULT, ...settings.dropSections])
  const published = ['auto', 'snapshot'].includes(settings.templateSource)
  let templates, stamp, cacheStamp, pending, lastStatus
  let nextCheck = 0
  function refresh() {
    try {
      const current = published ? signature(snapshot) : settings.templateSource
      if (published && !current) {
        pending = { missingSnapshot: true }
        return
      }
      if (!templates || stamp !== current) {
        templates = loadTemplateSet(settings)
        stamp = current
        nextCheck = 0
        cacheStamp = undefined
        ctx.logger?.info?.(`Codex prompts: ${templates.source} ${templates.revision}`)
      }
      if (published && Date.now() >= nextCheck) {
        nextCheck = Date.now() + 60000
        const file = catalogFiles()[0]
        const key = file ? file + signature(file) : 'missing'
        if (key !== cacheStamp) {
          pending = file ? differences(templates.raw, readCatalog(file)) : { unavailable: true }
          cacheStamp = key
        }
      }
    } catch (error) {
      pending = { error: error.name }
      ctx.logger?.warn?.(`Codex prompt refresh failed: ${error.name}`)
    }
  }
  function report(details = {}) {
    if (!settings.writeStatus) return
    try {
      const status = { source: templates?.source, revision: templates?.revision, mode: settings.mode,
        providers: settings.providers, newApi: { version, persistent: !!persistent, reviewModel: endpoint && settings.reviewModel === 'official' ? 'codex-auto-review' : 'session', cloud: !!endpoint && !!cloud?.enabled, threshold: cloud?.threshold, thresholds }, models: Object.keys(templates?.raw ?? {}), pending, ...details }
      const key = JSON.stringify(status)
      if (key === lastStatus) return
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      atomicWrite(join(dir, 'status.json'), { ...status, updatedAt: new Date().toISOString() })
      lastStatus = key
    } catch { /* Diagnostics must never block a request. */ }
  }
  refresh()
  report()
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    if (!settings.providers.includes(providerOf(context))) return result
    refresh()
    const model = context.modelSelection?.model ?? context.agent?.options?.model
    const raw = templates?.raw
    const template = raw && Object.hasOwn(raw, model) ? raw[model] : undefined
    if (!template) {
      report({ model, decision: 'dsh-fallback' })
      return result
    }
    const text = sanitizeTemplate(template, visibleTools(ctx, context))
    const transformed = transformAssembly(result, { text, mode: settings.mode, dropSections })
    const injected = transformed.sections[0]?.name === CODEX_SECTION
    report({ model, decision: injected ? 'injected' : 'existing-prefix', rawHash: hash(template),
      adaptedHash: injected ? hash(text) : undefined, sections: transformed.sections.map(section => section.name) })
    return transformed
  })
}
