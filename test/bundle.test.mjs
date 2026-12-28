import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import test from 'node:test'
import {
  CODEX_SECTION,
  HYBRID_DROP_DEFAULT,
  apply,
  loadTemplateSet,
  providerOf,
  readCatalogTemplates,
  sanitizeTemplate,
  transformAssembly,
} from '../index.js'

const RAW_TEMPLATE = `You are Codex, an agent based on GPT-6.

# Personality

Be a colleague.

# Other instructions:

- When you search for text, use functions.exec and exec_command with \`rg\`.

# Using skills

Skills are listed under "### Available skills".

# Plugins and Apps

A user can tag a plugin using [@plugin-name](plugin://{{plugin_id}}).
`

function fakeAssembly() {
  return {
    sections: [
      { name: 'harness:identity', text: 'You are an AI agent powered by DeepSeek Harness.' },
      { name: 'deployment:persona-prefix', text: 'You are a coding agent powered by the {{model}} model.' },
      { name: 'tool:bash', text: 'Prefer bash for file operations.' },
      { name: 'deployment:persona-suffix', text: '' },
      { name: 'tool:read', text: 'Use read for files.' },
    ],
    contexts: [],
    variables: { model: 'gpt-6.2-sol' },
  }
}

test('sanitizeTemplate drops Codex-only sections and placeholders', () => {
  const text = sanitizeTemplate(RAW_TEMPLATE)
  assert.match(text, /^You are Codex/u)
  assert.match(text, /# Personality/u)
  assert.match(text, /# Using skills/u)
  assert.doesNotMatch(text, /# Other instructions:/u)
  assert.doesNotMatch(text, /functions\.exec/u)
  assert.doesNotMatch(text, /# Plugins and Apps/u)
  assert.doesNotMatch(text, /\{\{/u)
})

test('standalone Codex plugin advice leaves neighboring skill sections intact', () => {
  const raw = '# Using skills\nKeep\n## Plugin Management and Suggestions\n`plugin_management`\n### Details\nSkip\n## Plugin Management and Testing\nKeep too\n# Next\nEnd'
  assert.equal(sanitizeTemplate(raw), '# Using skills\nKeep\n## Plugin Management and Testing\nKeep too\n# Next\nEnd\n')
  assert.equal(sanitizeTemplate(raw, new Set()), '# Next\nEnd\n')
})

test('legacy CLI editing bullets use only declared tools', () => {
  const raw = '## Editing constraints\n- Use `apply_patch` for this fixture.\n- Do not use Python when `apply_patch` is enough.\n- Keep this bullet.'
  const restricted = sanitizeTemplate(raw, new Set())
  assert.doesNotMatch(restricted, /apply_patch|Use edit|Use write/)
  assert.match(restricted, /- Do not use Python when an available file editing tool is enough\.\n- Keep this bullet\./)
  assert.match(sanitizeTemplate(raw, new Set(['edit'])), /- Use edit for this fixture/)
})

test('hybrid keeps DSH tool guidance and drops identity/persona', () => {
  const result = transformAssembly(fakeAssembly(), {
    text: 'CODEX PROMPT',
    mode: 'hybrid',
    dropSections: new Set(HYBRID_DROP_DEFAULT),
  })
  assert.equal(result.sections[0].name, CODEX_SECTION)
  assert.equal(result.sections[0].text, 'CODEX PROMPT')
  assert.equal(result.sections[0].interpolate, false)
  const names = result.sections.map(section => section.name)
  assert.deepEqual(names, [CODEX_SECTION, 'tool:bash', 'tool:read'])
  assert.equal(result.variables.model, 'gpt-6.2-sol')
})

test('replace keeps only the Codex prompt', () => {
  const result = transformAssembly(fakeAssembly(), {
    text: 'CODEX PROMPT',
    mode: 'replace',
    dropSections: new Set(),
  })
  assert.deepEqual(result.sections, [{ name: CODEX_SECTION, order: -2000, text: 'CODEX PROMPT', interpolate: false }])
})

test('providerOf reads the step selection and live agent options', () => {
  assert.equal(providerOf({ modelSelection: { provider: 'openai-codex', model: 'gpt-6.2-sol' } }), 'openai-codex')
  assert.equal(providerOf({ agent: { options: { provider: 'deepseek-official' } } }), 'deepseek-official')
  assert.equal(providerOf({}), undefined)
})

test('readCatalogTemplates parses a catalog cache and sanitizes it', () => {
  const home = mkdtempSync(join(dirname(new URL(import.meta.url).pathname), '.tmp-'))
  const dir = join(home, 'state', 'codex-subscription', 'model-catalog')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cache.json'), JSON.stringify({
    rawCatalog: {
      models: [
        { slug: 'gpt-6.2-sol', model_messages: { instructions_template: RAW_TEMPLATE } },
        { slug: 'gpt-6.2-astra', model_messages: { instructions_template: RAW_TEMPLATE } },
        { slug: 'no-template', model_messages: {} },
      ],
    },
  }))
  const catalog = readCatalogTemplates(home)
  assert.ok(catalog)
  assert.deepEqual(Object.keys(catalog.byModel).sort(), ['gpt-6.2-astra', 'gpt-6.2-sol'])
  assert.match(catalog.byModel['gpt-6.2-sol'], /^You are Codex/u)
  rmSync(home, { recursive: true, force: true })
})

test('file mode requires an explicit path', () => {
  assert.throws(() => loadTemplateSet({ templateSource: 'file', templateFile: '' }), /Missing templateFile/)
})

test('bridge rejects secrets and ambiguous endpoints before attaching hooks', () => {
  for(const endpoint of ['https://user@example.invalid/responses','https://example.invalid/responses?token=x','https://example.invalid/v1']) {
    assert.throws(() => apply({}, {cloudCompaction:{endpoint},writeStatus:false}), /exact Responses endpoint/)
  }
})

test('step declarations override the broader tool registry', async () => {
  let assemble
  apply({on:(name,fn)=>{if(name==='system-prompt/assemble')assemble=fn},tools:{getAll:()=>[{name:'skill'}]}},
    {templateSource:'file',templateFile:new URL('./fixture.md',import.meta.url),writeStatus:false})
  const render=async toolStep=>(await assemble({}, {toolStep,modelSelection:{provider:'newapi-codex',model:'gpt-6.2-sol'}},async()=>fakeAssembly())).sections[0].text
  assert.match(await render(),/Using skills/)
  assert.doesNotMatch(await render({declarations:[]}),/Using skills/)
})

test('apply rewrites only the configured provider and restores DSH prompt otherwise', async () => {
  let listener
  const ctx = {
    logger: { info() {} },
    on(name, callback) {
      if (name === 'system-prompt/assemble') listener = callback
      return () => {}
    },
  }
  apply(ctx, { templateSource: 'file', templateFile: new URL('./fixture.md', import.meta.url), writeStatus: false, mode: 'hybrid' })
  assert.equal(typeof listener, 'function')

  const deepseek = await listener(fakeAssembly(), { modelSelection: { provider: 'deepseek-official', model: 'deepseek-flash' } }, async () => fakeAssembly())
  assert.equal(deepseek.sections[0].name, 'harness:identity')

  const codex = await listener(fakeAssembly(), { modelSelection: { provider: 'openai-codex', model: 'gpt-6.2-sol' } }, async () => fakeAssembly())
  assert.equal(codex.sections[0].name, CODEX_SECTION)
  assert.ok(codex.sections.some(section => section.name === 'tool:bash'))
})
