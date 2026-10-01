const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const path = require('node:path')

const moved = ['word-study', 'eisegesis-check', 'get-cross-refs', 'draft-sermon', 'fetch-commentary', 'group-guide-generate', 'group-guide-save', 'series-synthesize', 'mission-brief']
const main = fs.readFileSync(path.join(__dirname, '../main.js'), 'utf8')
const input = { word: 'love', clauseText: 'God loved', reference: 'John 3:16', manuscriptText: 'A manuscript sufficiently long to require a real review of interpretation.', passageContext: { reference: 'John 3:16' }, analysis: { reference: 'John 3:16' }, messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }], guide: {}, series: {}, biblicalThemes: [], force: true }
const fakeStore = () => {
  const data = new Map()
  return { get: (key, fallback) => data.has(key) ? data.get(key) : fallback, set: (key, value) => data.set(key, value) }
}

async function exerciseHandler(source, name, hosted = true, enabled = true) {
  const start = source.indexOf(`ipcMain.handle('${name}'`)
  assert.ok(start >= 0)
  const end = source.indexOf('\n})', start) + 3
  let handler, calls = 0
  const forbidden = () => { throw new Error('DIRECT_KEY_PATH') }
  const context = {
    ipcMain: { handle: (_name, fn) => { handler = fn } },
    hosted: { hostedBaseUrl: () => hosted ? 'https://test.invalid' : null },
    hostedTool: async (tool) => { assert.equal(tool, name); calls++; return name === 'profile-extract-insights' ? [] : { result: name } },
    store: fakeStore(), INITIAL_PROFILE: {}, guideKeyFor: () => 'guide', require,
    requireFeature: forbidden, requireSecret: forbidden, resolveSecret: forbidden,
    isRetrievalEnabled: () => enabled, loadRetrievalManifest: forbidden, packageMetadata: { featureFlags: {} },
  }
  vm.runInNewContext(source.slice(start, end), context)
  const result = await handler(null, input)
  if (!enabled) { assert.equal(result.status, 'disabled'); assert.equal(calls, 0); return }
  assert.equal(calls, 1, `${name} must make exactly one hosted call`)
}
for (const name of moved) {
  test(`${name}: hosted IPC cannot reach a direct-key or local license path`, () => exerciseHandler(main, name))
}
test('routing proof rejects a handler mutated back to the direct client', async () => {
  const mutant = main.replace("return hostedTool('mission-brief', { analysis, draft })", "return requireSecret('ANTHROPIC_KEY', 'Anthropic')")
  assert.notEqual(mutant, main)
  await assert.rejects(exerciseHandler(mutant, 'mission-brief'), /DIRECT_KEY_PATH/)
})
test('non-hosted handlers still enter their original local branch', async () => {
  for (const name of moved) await assert.rejects(exerciseHandler(main, name, false), /DIRECT_KEY_PATH/)
})
test('delivery hosted gap never reaches either key getter', async () => {
  await assert.rejects(exerciseHandler(main, 'review-delivery'), /HOSTED_TOOL_UNAVAILABLE/)
})

// An isolated process facade avoids modifying any environment variables.
function loadClient(fetch, timers = {}) {
  const filename = path.join(__dirname, 'client.js')
  const context = { module: { exports: {} }, require: createRequire(filename), process: { env: { OPERATOR_API_URL: 'https://test.invalid' } }, fetch, AbortController, setTimeout, clearTimeout, TextDecoder, TypeError, ...timers }
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context)
  return context.module.exports
}
function clientInput(name) {
  return { ...input, guide: require('../groupguide/test-fixture').fixture() }
}
for (const name of moved) {
  test(`${name}: client sends data, device token, consent and stable retry identity`, async () => {
    const requests = []
    let attempts = 0
    const client = loadClient(async (url, options) => {
      requests.push({ url, options, body: JSON.parse(options.body) })
      if (attempts++ === 0) throw new TypeError('network lost')
      return { ok: true, status: 200, text: async () => '{"result":true}' }
    }, { setTimeout: (fn, ms) => ms === 2000 ? (queueMicrotask(fn), 0) : setTimeout(fn, ms) })
    const store = fakeStore()
    store.set('operator-device-token', 'test-token')
    await client.tool(store, name, clientInput(name))
    assert.equal(requests[0].body.requestId, requests[1].body.requestId)
    assert.equal(requests[1].url, `https://test.invalid/v1/${name}`)
    assert.equal(requests[1].options.headers.authorization, 'Bearer test-token')
    assert.equal(requests[1].body.aiConsentVersion, 'operator-ai-processing-v1')
    assert.deepEqual(Object.keys(requests[1].body).sort(), ['aiConsentVersion', 'input', 'requestId'])
    await client.tool(store, name, clientInput(name))
    assert.notEqual(requests[1].body.requestId, requests[2].body.requestId)
  })
  test(`${name}: client keeps structured server refusal`, async () => {
    const client = loadClient(async () => ({ ok: false, status: 402, text: async () => '{"error":"UPGRADE_REQUIRED","message":"Plan limit"}' }))
    await assert.rejects(client.tool(fakeStore(), name, clientInput(name)), error => error.code === 'UPGRADE_REQUIRED' && error.status === 402)
  })
}
test('hosted errors and recovery buttons never advise entering an API key', () => {
  const ts = require('typescript')
  const source = fs.readFileSync(path.join(__dirname, '../../src/lib/apiErrors.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
  const context = { exports: {}, require: () => ({ OFFER_TAG: '__OPERATOR_OFFER__' }) }
  vm.runInNewContext(js, context)
  assert.equal(context.exports.friendlyApiError('A tool failed').headline, 'Could not finish this tool')
  for (const error of [
    'HOSTED_TOOL_UNAVAILABLE: Delivery review is not available on hosted builds yet.',
    '__OPERATOR_OFFER__{"error":"GENERATION_FAILED","status":500,"message":"The Operator could not finish this tool. Try again in a moment."}',
    '__OPERATOR_OFFER__{"error":"ACCOUNT_REQUIRED","status":401,"message":"Sign in to your Operator account to use this tool."}',
  ]) {
    const friendly = context.exports.friendlyApiError(error)
    assert.doesNotMatch(`${friendly.headline} ${friendly.detail}`, /add.*key|paste.*key|key.*not working|API settings/i)
  }
  for (const filename of ['WordStudyDrawer.tsx', 'PlainRead.tsx']) {
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../../src/components', filename), 'utf8'), /CHECK API SETTINGS/)
  }
})

test('disabled commentary never reaches hosted service', () => exerciseHandler(main, 'fetch-commentary', true, false))
test('unused hosted profile extraction cannot fall through to a stored key', async () => {
  await assert.rejects(exerciseHandler(main, 'profile-extract-insights'), /HOSTED_TOOL_UNAVAILABLE/)
})

test('timeout and in-progress replies poll until saved output, with one request identity', async () => {
  const ids = [], timers = []
  let calls = 0
  const client = loadClient(async (_url, options) => {
    ids.push(JSON.parse(options.body).requestId)
    calls++
    if (calls === 1) throw Object.assign(new Error('timeout'), { name: 'AbortError' })
    if (calls === 2) return { ok: false, status: 409, text: async () => '{"error":"REQUEST_IN_PROGRESS"}' }
    return { ok: true, status: 200, text: async () => '{"saved":true}' }
  }, { setTimeout: (fn, ms) => { timers.push(ms); if (ms === 2000) queueMicrotask(fn); return 0 } })
  assert.equal((await client.tool(fakeStore(), 'draft-sermon', clientInput('draft-sermon'))).saved, true)
  assert.equal(calls, 3)
  assert.equal(new Set(ids).size, 1)
  assert.equal(timers.filter(ms => ms === 2000).length, 2)
})
test('404 and 413 HTML responses become actionable tool messages', async () => {
  for (const status of [404, 413]) {
    const client = loadClient(async () => ({ ok: false, status, text: async () => '<html>Cannot POST /v1/word-study</html>' }))
    await assert.rejects(client.tool(fakeStore(), 'word-study', clientInput('word-study')), error => {
      assert.doesNotMatch(error.message, /html|Cannot POST/)
      assert.match(error.message, status === 404 ? /app\/server update/ : /Shorten.*passage/)
      return true
    })
  }
})
test('wire projection preserves group verifier sources and edited guide while removing unused megabytes', async () => {
  const { sourcePayload, validateGroupGuide } = require('../groupguide')
  const { projectToolInput } = require('../plainread/hosted-tool-input')
  const guide = require('../groupguide/test-fixture').fixture()
  const input = {
    analysis: { reference: guide.reference, passageText: 'The devil was thrown into the lake of fire. '.repeat(100), translation: 'kjv', phrases: [{ text: 'the devil', type: 'subject', connective: null, unused: 'z'.repeat(100000) }], unused: 'x'.repeat(100000) },
    plainDoc: { verification: { status: 'ok', audit: 'z'.repeat(100000) }, meaning: { mainClaim: 'Judgment' }, unused: 'y'.repeat(100000) },
    guide: { ...guide, verification: { audit: 'z'.repeat(100000) } },
  }
  const projected = projectToolInput('group-guide-save', input)
  assert.deepEqual(sourcePayload(projected.analysis, projected.plainDoc), sourcePayload(input.analysis, input.plainDoc))
  assert.deepEqual(validateGroupGuide(projected.guide), validateGroupGuide(guide))
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > 60000)
  assert.ok(Buffer.byteLength(JSON.stringify(projected)) < 60000)
  let wire
  const client = loadClient(async (_url, options) => { wire = JSON.parse(options.body).input; return { ok: true, status: 200, text: async () => '{}' } })
  await client.tool(fakeStore(), 'group-guide-save', input)
  assert.deepEqual(wire, JSON.parse(JSON.stringify(projected)))
})
test('ESV missing-key guidance is distinct and offers public-domain translations', () => {
  const start = main.indexOf('function requireSecret(')
  const end = main.indexOf('\nfunction buildMenu', start)
  const context = { resolveSecret: () => '', hosted: { hostedBaseUrl: () => 'https://test.invalid' } }
  vm.runInNewContext(main.slice(start, end), context)
  assert.throws(() => context.requireSecret('ESV_KEY', 'ESV'), error => /ESV_TEXT_UNAVAILABLE/.test(error.message) && /KJV/.test(error.message) && !/HOSTED_TOOL/.test(error.message))
  context.resolveSecret = () => 'fake-esv-key'
  assert.equal(context.requireSecret('ESV_KEY', 'ESV'), 'fake-esv-key')
})
test('all tool screens publish tagged allowance offers through preload subscription', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8')
  let api, calls = []
  const tagged = '__OPERATOR_OFFER__' + JSON.stringify({ status: 402, error: 'UPGRADE_REQUIRED', actions: [{ kind: 'topup', label: 'Add studies' }] })
  vm.runInNewContext(source, { process: { platform: 'test' }, require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value } }, ipcRenderer: { invoke: async () => { throw new Error(tagged) } } }) })
  const unsubscribe = api.onHostedToolOffer(message => calls.push(message))
  for (const name of ['wordStudy', 'getCrossRefs', 'draftSermon', 'fetchCommentary', 'groupGuideGenerate', 'groupGuideSave', 'seriesSynthesize', 'missionBrief']) {
    await assert.rejects(api[name]({}), /__OPERATOR_OFFER__/)
  }
  assert.equal(calls.length, 8)
  assert.ok(calls.every(message => message === tagged))
  unsubscribe()
  await assert.rejects(api.wordStudy({}))
  assert.equal(calls.length, 8)
  const app = fs.readFileSync(path.join(__dirname, '../../src/App.tsx'), 'utf8')
  assert.match(app, /onHostedToolOffer\?\.\([\s\S]*?offerFromError\(message\)[\s\S]*?setUpgradeOffer\(offer\)/)
})

test('always-offline fetch settles in at most three attempts', async () => {
  let attempts = 0
  const client = loadClient(async () => { if (++attempts > 5) throw new Error('UNBOUNDED_RETRY'); throw new TypeError('offline') }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
  await assert.rejects(client.tool(fakeStore(), 'word-study', clientInput('word-study')), /server isn't responding/)
  assert.equal(attempts, 3)
})
test('accepted then disconnected request polls to saved result', async () => {
  let calls = 0; const ids = []
  const client = loadClient(async (_url, opts) => {
    ids.push(JSON.parse(opts.body).requestId)
    if (++calls === 1) return { ok: false, status: 409, text: async () => '{"error":"REQUEST_IN_PROGRESS"}' }
    if (calls === 2) throw Object.assign(new Error('timeout'), { name: 'AbortError' })
    if (calls < 7) throw new TypeError('lost response')
    return { ok: true, status: 200, text: async () => '{"saved":true}' }
  }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
  assert.equal((await client.tool(fakeStore(), 'draft-sermon', clientInput('draft-sermon'))).saved, true)
  assert.equal(new Set(ids).size, 1); assert.equal(calls, 7)
})
test('automatic watchdog suppresses offers without latching 402/403; manual click emits once', async () => {
  for (const status of [402, 403]) {
    let api, calls = 0, offers = 0, me = { accountId: 'a', plan: 'free', paying: false, used: 0 }
    const tagged = '__OPERATOR_OFFER__' + JSON.stringify({ status, error: status === 402 ? 'UPGRADE_REQUIRED' : 'FORBIDDEN' })
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), { process: { platform: 'test' }, require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value } }, ipcRenderer: { invoke: async (name) => { if (name === 'hosted-me') return me; calls++; throw new Error(tagged) } } }) })
    api.onHostedToolOffer(() => offers++)
    await api.hostedMe()
    assert.equal((await api.flagManuscript({})).error, 'WATCHDOG_OFF')
    await api.flagManuscript({}); assert.equal(calls, 2); assert.equal(offers, 0)
    me.used++; await api.hostedMe(); await api.flagManuscript({}); assert.equal(calls, 3)
    await assert.rejects(api.flagManuscript({ manual: true })); assert.equal(calls, 4); assert.equal(offers, status === 402 ? 1 : 0)
    me = { ...me, plan: 'starter', paying: true }; await api.hostedMe(); await api.flagManuscript({}); assert.equal(calls, 5)
  }
})
test('error wording is scoped to the requesting surface', () => {
  const context = { exports: {}, require: () => ({ OFFER_TAG: '__OPERATOR_OFFER__' }) }
  vm.runInNewContext(require('typescript').transpile(fs.readFileSync('src/lib/apiErrors.ts', 'utf8'), { module: require('typescript').ModuleKind.CommonJS }), context)
  for (const [surface, headline] of [['analyze','Could not finish the analysis'], ['plain-read','Could not finish the reading'], ['ask','Could not answer the question'], ['tool','Could not finish this tool']]) {
    assert.equal(context.exports.friendlyApiError('failed', surface).headline, headline)
    for (const error of ['INPUT_TOO_LARGE', '413', '__OPERATOR_OFFER__{"error":"INPUT_TOO_LARGE","message":"This tool input is too large"}']) assert.doesNotMatch(context.exports.friendlyApiError(error, surface).detail, /edited guide/)
  }
  assert.match(context.exports.friendlyApiError('INPUT_TOO_LARGE', 'group-guide-save').detail, /edited guide/)
  assert.equal(context.exports.friendlyApiError('Cannot reach the internet. Check your connection and try again.').headline, 'Cannot reach the internet')
  assert.match(fs.readFileSync('src/App.tsx','utf8'), /setPlainError\(friendlyApiError\(e, 'plain-read'\)\)/)
  assert.match(fs.readFileSync('src/App.tsx','utf8'), /friendlyApiError\(e, 'analyze'\)/)
  assert.match(fs.readFileSync('src/components/AskPanel.tsx','utf8'), /friendlyApiError\(e, 'ask'\)/)
})

test('pre-header timeouts also settle unless acceptance is known', async () => {
  let calls = 0
  const client = loadClient(async () => { if (++calls > 5) throw new Error('UNBOUNDED_RETRY'); throw Object.assign(new Error('timeout before headers'), { name: 'AbortError' }) }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
  await assert.rejects(client.tool(fakeStore(), 'word-study', clientInput('word-study')), /The server isn't responding/)
  assert.equal(calls, 3)
})

test('gateway pages and malformed success recover under one ID; never return or cache HTML', async () => {
  for (const status of [200, 502, 503]) {
    let calls = 0; const ids = []; const store = fakeStore()
    const client = loadClient(async (_url, opts) => {
      ids.push(JSON.parse(opts.body).requestId)
      return ++calls === 1 ? { ok: status === 200, status, text: async () => '<html>gateway</html>' } : { ok: true, status: 200, text: async () => '{"saved":true}' }
    }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
    assert.equal((await client.tool(store, 'draft-sermon', clientInput('draft-sermon'))).saved, true)
    assert.equal(calls, 2); assert.equal(new Set(ids).size, 1)
    assert.equal(Object.keys(store.get('operator-pending-model-requests')).length, 0)
  }
})
test('silent timeouts use the light/heavy budgets and preserve IDs for a later retry', async () => {
  for (const [name, attempts, timeout] of [['word-study', 3, 150000], ['get-cross-refs', 3, 60000], ['draft-sermon', 40, 180000]]) {
    let calls = 0; const delays = []; const ids = []; const store = fakeStore(); let failing = true
    const client = loadClient(async (_url, opts) => {
      calls++; ids.push(JSON.parse(opts.body).requestId)
      if (failing) throw Object.assign(new Error('silent'), { name: 'AbortError' })
      return { ok: true, status: 200, text: async () => '{"saved":true}' }
    }, { setTimeout: (fn, ms) => { delays.push(ms); if (ms === 2000) queueMicrotask(fn); return 0 } })
    await assert.rejects(client.tool(store, name, clientInput(name)), /The server isn't responding/)
    assert.equal(calls, attempts); assert.deepEqual(delays.filter(ms => ms !== 2000), Array(attempts).fill(timeout))
    assert.equal(Object.keys(store.get('operator-pending-model-requests')).length, 1)
    failing = false; await client.tool(store, name, clientInput(name)); assert.equal(new Set(ids).size, 1)
  }
})
test('pending ledger evicts oldest at 128 and retains newer identities', async () => {
  const store = fakeStore(); const seeded = Object.fromEntries(Array.from({ length: 128 }, (_, i) => ['old-' + i, { id: 'id-' + i, updatedAt: i, protected: false }]))
  store.set('operator-pending-model-requests', seeded)
  const client = loadClient(async () => { throw Object.assign(new Error('silent'), { name: 'AbortError' }) }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
  await assert.rejects(client.tool(store, 'word-study', clientInput('word-study')))
  const ledger = store.get('operator-pending-model-requests')
  assert.equal(Object.keys(ledger).length, 128); assert.equal(ledger['old-0'], undefined); assert.equal(ledger['old-1'].id, 'id-1')
  assert.ok(Number.isFinite(ledger['old-1'].updatedAt))
})
test('legacy pending IDs migrate without changing request identity', async () => {
  const store = fakeStore(); const ids = []; let failing = true
  const client = loadClient(async (_url, options) => {
    ids.push(JSON.parse(options.body).requestId)
    if (failing) throw Object.assign(new Error('silent'), { name: 'AbortError' })
    return { ok: true, status: 200, text: async () => '{"saved":true}' }
  })
  await assert.rejects(client.tool(store, 'word-study', clientInput('word-study')))
  const ledger = store.get('operator-pending-model-requests'); const [fingerprint] = Object.keys(ledger)
  store.set('operator-pending-model-requests', { [fingerprint]: ledger[fingerprint].id })
  failing = false; await client.tool(store, 'word-study', clientInput('word-study'))
  assert.equal(new Set(ids).size, 1); assert.equal(Object.keys(store.get('operator-pending-model-requests')).length, 0)
})
test('pending ledger refreshes recency and an old completion cannot clear a replacement ID', async () => {
  const store = fakeStore(); const seeded = Object.fromEntries(Array.from({ length: 128 }, (_, i) => [`entry-${i}`, { id: `id-${i}`, updatedAt: i, protected: false }]))
  store.set('operator-pending-model-requests', seeded)
  let resolve
  const client = loadClient((_url, options) => new Promise(done => { resolve = { done, id: JSON.parse(options.body).requestId } }))
  const running = client.tool(store, 'word-study', clientInput('word-study'))
  const activeLedger = store.get('operator-pending-model-requests')
  const activeFingerprint = Object.keys(activeLedger).find(key => activeLedger[key].id === resolve.id)
  const activeLedgerSize = Object.keys(activeLedger).length
  const oldestWasEvicted = activeLedger['entry-0'] === undefined
  if (activeFingerprint) {
    activeLedger[activeFingerprint] = { id: 'replacement-id', updatedAt: Date.now() + 1 }
    store.set('operator-pending-model-requests', activeLedger)
  }
  resolve.done({ ok: true, status: 200, text: async () => '{"saved":true}' })
  await running
  assert.ok(activeFingerprint)
  assert.equal(activeLedgerSize, 128)
  assert.equal(oldestWasEvicted, true, 'oldest existing entry must be evicted')
  assert.equal(store.get('operator-pending-model-requests')[activeFingerprint].id, 'replacement-id')
})
test('reopening an existing pending request refreshes it before LRU eviction', async () => {
  const store = fakeStore(); const seen = []
  const client = loadClient(async (_url, options) => { seen.push(JSON.parse(options.body).requestId); throw Object.assign(new Error('silent'), { name: 'AbortError' }) })
  await assert.rejects(client.tool(store, 'word-study', clientInput('word-study')))
  const first = store.get('operator-pending-model-requests'); const [fingerprint] = Object.keys(first); const id = first[fingerprint].id
  const crowded = { [fingerprint]: { id, updatedAt: -1, protected: false } }
  for (let i = 1; i < 128; i++) crowded[`newer-${i}`] = { id: `newer-id-${i}`, updatedAt: i, protected: false }
  store.set('operator-pending-model-requests', crowded)
  await assert.rejects(client.tool(store, 'word-study', clientInput('word-study')))
  assert.equal(seen[0], seen[1])
  await assert.rejects(client.tool(store, 'get-cross-refs', clientInput('get-cross-refs')))
  const refreshed = store.get('operator-pending-model-requests')
  assert.equal(refreshed[fingerprint].id, id); assert.equal(Object.keys(refreshed).length, 128)
  assert.equal(refreshed['newer-1'], undefined, 'the next-oldest entry should be evicted')
})
test('daily limits retain reset detail and incidental 413 cannot outrank the actual error', () => {
  const context = { exports: {}, require: () => ({ OFFER_TAG: '__OPERATOR_OFFER__' }) }
  vm.runInNewContext(require('typescript').transpile(fs.readFileSync('src/lib/apiErrors.ts', 'utf8'), { module: require('typescript').ModuleKind.CommonJS }), context)
  const f = context.exports.friendlyApiError
  assert.match(f('__OPERATOR_OFFER__' + JSON.stringify({ error: 'TOOL_DAILY_LIMIT', headline: 'Daily limit reached', message: 'The 20-per-day limit resets over 24 hours.' })).detail, /20-per-day.*resets.*24 hours/)
  for (const [raw, expected] of [['429 request id abc413xyz','Too many requests, too fast'], ['529 id 413','Anthropic is overloaded right now'], ['network error trace 413','Cannot reach the internet']]) assert.equal(f(raw).headline, expected)
})
test('terminal refusals stop polling and clear IDs while accounting ambiguity retains them', async () => {
  for (const [status, code, retained] of [[402,'UPGRADE_REQUIRED',false],[429,'TOOL_DAILY_LIMIT',false],[503,'SERVICE_PAUSED',false],[503,'ACCOUNTING_UNAVAILABLE',true]]) {
    let calls = 0; const store = fakeStore()
    const client = loadClient(async () => { calls++; return { ok: false, status, text: async () => JSON.stringify({ error: code }) } }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
    await assert.rejects(client.tool(store, 'draft-sermon', clientInput('draft-sermon')), error => error.code === code)
    assert.equal(calls, 1); assert.equal(Object.keys(store.get('operator-pending-model-requests')).length, retained ? 1 : 0)
  }
})
test('anonymous watchdog never sends an automatic model request, including before first refresh', async () => {
  let api, calls = []
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), { process: { platform: 'test' }, require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value } }, ipcRenderer: { invoke: async name => { calls.push(name); if (name === 'hosted-enabled') return true; if (name === 'hosted-me') return { accountId: null }; throw new Error('MODEL_CALLED') } } }) })
  assert.equal((await api.flagManuscript({ manuscriptText: 'x' })).error, 'WATCHDOG_OFF')
  assert.deepEqual(calls, ['hosted-enabled', 'hosted-me']); await api.flagManuscript({ manuscriptText: 'y' }); assert.deepEqual(calls, ['hosted-enabled', 'hosted-me'])
})
test('local watchdog runs automatically while hosted offline refresh preserves a known paid account', async () => {
  for (const hosted of [false, true]) {
    let api, modelCalls = 0, me = hosted ? { accountId: 'paid', plan: 'starter' } : null
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../preload.js'), 'utf8'), { process: { platform: 'test' }, require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value } }, ipcRenderer: { invoke: async name => {
      if (name === 'hosted-enabled') return hosted
      if (name === 'hosted-me') return me
      if (name === 'eisegesis-check') { modelCalls++; return { flags: [] } }
      throw new Error(name)
    } } }) })
    if (hosted) await api.hostedMe()
    await api.flagManuscript({ manuscriptText: 'first' }); assert.equal(modelCalls, 1)
    if (hosted) { me = null; await api.hostedMe(); await api.flagManuscript({ manuscriptText: 'offline refresh' }); assert.equal(modelCalls, 2) }
  }
})
test('unreadable 2xx stops with transport error retaining retry ID, without returning a cacheable result', async () => {
  let calls = 0; const store = fakeStore(); const ids = []
  const client = loadClient(async (_url, opts) => { ids.push(JSON.parse(opts.body).requestId); calls++; return { ok: true, status: 200, text: async () => '<html>broken</html>' } }, { setTimeout: (fn, ms) => { if(ms===2000) queueMicrotask(fn); return 0 } })
  await assert.rejects(client.tool(store, 'word-study', clientInput('word-study')), /server isn't responding/)
  assert.equal(calls, 3); assert.equal(new Set(ids).size,1); assert.equal(Object.keys(store.get('operator-pending-model-requests')).length,1)
})
test('accepted heavy job keeps polling through repeated gateway pages until settlement', async () => {
  let calls = 0; const ids = []
  const client = loadClient(async (_url, options) => {
    ids.push(JSON.parse(options.body).requestId); calls++
    if (calls === 1) return { ok:false, status:409, text:async () => '{"error":"REQUEST_IN_PROGRESS"}' }
    if (calls < 7) return { ok:false, status:calls % 2 ? 502 : 503, text:async () => '<html>gateway</html>' }
    return { ok:true, status:200, text:async () => '{"saved":true}' }
  }, { setTimeout:(fn,ms) => { if(ms===2000) queueMicrotask(fn); return 0 } })
  assert.equal((await client.tool(fakeStore(),'draft-sermon',clientInput('draft-sermon'))).saved,true)
  assert.equal(calls,7); assert.equal(new Set(ids).size,1)
})
test('JSON gateway bodies without a recognized Operator code keep the same pending ID', async () => {
  for (const [status, body] of [[502, '{"message":"Bad Gateway"}'], [503, '{"error":"SERVICE_UNAVAILABLE"}'], [503, '{"error":"BAD_RESPONSE"}']]) {
    let calls = 0; const ids = []
    const client = loadClient(async (_url, options) => {
      ids.push(JSON.parse(options.body).requestId)
      if (++calls < 5) return { ok: false, status, text: async () => body }
      return { ok: true, status: 200, text: async () => '{"saved":true}' }
    }, { setTimeout: (fn, ms) => { if (ms === 2000) queueMicrotask(fn); return 0 } })
    assert.equal((await client.tool(fakeStore(), 'draft-sermon', clientInput('draft-sermon'))).saved, true)
    assert.equal(calls, 5); assert.equal(new Set(ids).size, 1)
  }
})
test('the configured timeout signal actually aborts a silent fetch', async () => {
  let calls = 0; const delays = []; let activeReject; let activeSignal
  const client = loadClient((_url, options) => new Promise((_resolve, reject) => {
    calls++
    assert.ok(options.signal, 'fetch must receive the configured AbortSignal')
    activeReject = reject; activeSignal = options.signal
    options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted by signal'), { name: 'AbortError' })), { once: true })
  }), { setTimeout: (fn, ms) => { delays.push(ms); if (ms === 2000) queueMicrotask(fn); else queueMicrotask(() => { fn(); if (!activeSignal?.aborted) activeReject(new Error('timeout callback did not abort')) }); return 0 } })
  await assert.rejects(client.tool(fakeStore(), 'word-study', clientInput('word-study')), /server isn't responding/)
  assert.equal(calls, 3); assert.ok(delays.includes(150000))
})
