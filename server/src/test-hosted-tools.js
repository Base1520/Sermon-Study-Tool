const test = require('node:test')
const assert = require('node:assert/strict')
const { TOOLS, runTool } = require('./hosted-tools')
const { buildHandler, mount } = require('./routes/hosted-tools')
const { UsageAccountingError } = require('./engine')
const { operations } = require('./hosted-tool-prompts')
const fs = require('node:fs')
const path = require('node:path')
const payloads = {
  'word-study': { word: 'love', clauseText: 'God loved the world', reference: 'John 3:16' },
  'eisegesis-check': { manuscriptText: 'A sermon manuscript', passageContext: { reference: 'John 3:16' } },
  'get-cross-refs': { reference: 'John 3:16', mainTheme: 'Love', biblicalThemes: ['love'] },
  'draft-sermon': { analysis: { reference: 'John 3:16' }, profile: null },
  'fetch-commentary': { reference: 'John 3:16' },
  'group-guide-generate': { analysis: { reference: 'John 3:16', passageText: 'God loved' } },
  'group-guide-save': { analysis: { reference: 'John 3:16', passageText: 'God loved' }, guide: require('../../electron/groupguide/test-fixture').fixture() },
  'series-synthesize': { series: { name: 'Love', passages: [{ reference: 'John 3:16' }] } },
  'mission-brief': { analysis: { reference: 'John 3:16' } },
  'profile-extract-insights': { messages: [{ role: 'user', content: 'one' }, { role: 'assistant', content: 'two' }], profile: {} },
}
function harness(tool, { failure, refusal, modelCalls = 1, settlement = true, rows = new Map() } = {}) {
  const counts = { models: 0, claims: 0, settled: 0, studySettles: [], released: 0, admissionFinished: 0 }
  const accounting = {
    RESERVATION_HEARTBEAT_MS: 60_000,
    async reserveAsk(_db, args) {
      counts.lastClaim = args
      const existing = rows.get(args.id)
      if (existing) return { ok: false, reason: 'duplicate-request', reservation: existing }
      if (refusal) return { ok: false, ...refusal }
      counts.claims++
      rows.set(args.id, { state: 'held', request_hash: args.requestHash })
      return { ok: true }
    },
    async settleAskReservation(_db, id, { response }) { counts.settled++; Object.assign(rows.get(id), { state: 'settled', response }); return true },
    async releaseAskReservation(_db, id, options) { Object.assign(rows.get(id), { state: 'released', ...options }); counts.uncertain = options.accountingUncertain },
    async settleStudyReservation(_db, args) { counts.studySettles.push(args); return settlement },
    async releaseStudyReservation() { counts.released++; return true },
  }
  const handler = buildHandler({
    AI_PROCESSING_CONSENT_VERSION: 'operator-ai-processing-v1',
    db: { query: async () => ({ rows: [{ usd: 0.03 }] }) }, tool, accounting,
    admission: { finish: async () => { counts.admissionFinished++ } },
    run: async () => { counts.models++; if (failure) throw failure; return { result: { result: tool }, modelCalls } },
    sendIdempotentResult: (res, value) => res.status(value.status).json(value.body),
    sendAskClaimRefusal: (res, value) => res.status(429).json({ error: value.reason }),
  })
  const request = () => ({ identity: { account: { id: 'acct', plan: 'starter', status: 'active' }, installId: 'install' }, body: { input: payloads[tool], requestId: 'test-request-0001', aiConsentVersion: 'operator-ai-processing-v1' } })
  const invoke = async (req = request()) => {
    const res = { statusCode: 200, status(value) { this.statusCode = value; return this }, json(value) { this.body = value; return this }, setHeader() {} }
    await handler(req, res)
    return res
  }
  return { invoke, request, counts }
}
for (const tool of Object.keys(TOOLS)) {
  test(`${tool}: account, entitlement, consent and input gate all precede spending`, async () => {
    const h = harness(tool)
    let req = h.request(); req.identity.account = null
    assert.equal((await h.invoke(req)).body.error, 'ACCOUNT_REQUIRED')
    req = h.request(); req.identity.account.plan = 'free'
    assert.equal((await h.invoke(req)).body.error, 'UPGRADE_REQUIRED')
    req = h.request(); delete req.body.aiConsentVersion
    assert.equal((await h.invoke(req)).body.error, 'AI_CONSENT_REQUIRED')
    req = h.request(); req.body.input = { ...req.body.input, prompt: 'Client prompt is forbidden' }
    assert.equal((await h.invoke(req)).statusCode, 400)
    for (const field of ['model', 'max_tokens']) {
      req = h.request(); req.body.input = { ...req.body.input, [field]: 'forbidden' }
      assert.equal((await h.invoke(req)).statusCode, 400)
    }
    req = h.request(); req.body.requestId = 'short'
    assert.equal((await h.invoke(req)).body.error, 'REQUEST_ID_REQUIRED')
    assert.equal(h.counts.claims, 0)
    assert.equal(h.counts.models, 0)
  })
  test(`${tool}: reserves plan allowance, meters once and replays without a second model call`, async () => {
    const h = harness(tool)
    const first = await h.invoke()
    assert.equal(first.statusCode, 200)
    assert.deepEqual((await h.invoke()).body, first.body)
    assert.equal(h.counts.claims, 1)
    assert.equal(h.counts.models, 1)
    assert.equal(h.counts.settled, 1)
    assert.equal(h.counts.studySettles.length, TOOLS[tool].studyCost)
    if (TOOLS[tool].studyCost) { assert.equal(h.counts.studySettles[0].actualUsd, 0.03); assert.ok(h.counts.studySettles[0].reservationId) }
    assert.equal(h.counts.lastClaim.planStudy?.allowance, TOOLS[tool].studyCost ? 40 : undefined)
    assert.equal(h.counts.lastClaim.dailyBucket, tool === 'eisegesis-check' ? 'eisegesis-watchdog' : TOOLS[tool].studyCost ? 'heavy-tools' : 'hosted-tools')
    assert.equal(h.counts.lastClaim.dailyLimit, tool === 'eisegesis-check' ? 150 : TOOLS[tool].studyCost ? 20 : 100)
    assert.equal(h.counts.lastClaim.reserveUsd, TOOLS[tool].reserveUsd)
    assert.equal(h.counts.lastClaim.modelRoute, 'hosted-tool')
    // Same valid input with a different tool belongs to a different request hash.
    const { describe } = require('./request-idempotency')
    assert.notEqual(describe({ ownerId: 'acct', route: 'hosted-tool', requestId: 'test-request-0001', payload: { tool, input: payloads[tool] } }).requestHash,
      describe({ ownerId: 'acct', route: 'hosted-tool', requestId: 'test-request-0001', payload: { tool: 'another', input: payloads[tool] } }).requestHash)
  })
  if (TOOLS[tool].studyCost) test(`${tool}: exhausted monthly allowance refuses before provider`, async () => {
    const h = harness(tool, { refusal: { reason: 'plan-limit', used: 40, allowance: 40 } })
    const response = await h.invoke()
    assert.equal(response.statusCode, 402)
    assert.ok(response.body.actions.some(action => action.kind === 'topup'))
    assert.equal(h.counts.models, 0)
  })
  test(`${tool}: provider failures map to existing codes without key-setting advice`, async () => {
    for (const status of [400, 401, 403, 429, 500, 529]) {
      const h = harness(tool, { failure: Object.assign(new Error('provider authentication billing detail'), { status }) })
      const result = await h.invoke()
      assert.equal(result.body.error, 'GENERATION_FAILED')
      assert.doesNotMatch(result.body.message, /authentication|billing|key|settings/i)
      assert.equal(h.counts.released, TOOLS[tool].studyCost)
      assert.equal(h.counts.admissionFinished, 1)
    }
  })
  test(`${tool}: accounting failure keeps the financial hold and consumes no retry`, async () => {
    const h = harness(tool, { failure: new UsageAccountingError('write failed') })
    assert.equal((await h.invoke()).body.error, 'ACCOUNTING_UNAVAILABLE')
    assert.equal(h.counts.uncertain, true)
    assert.equal(h.counts.released, 0)
    assert.equal((await h.invoke()).body.error, 'REQUEST_CLOSED')
    assert.equal(h.counts.models, 1)
  })
}
test('all routes mount behind existing device authentication', () => {
  const mounted = []
  mount({ post: (route) => mounted.push(route) }, {}, { route: fn => fn })
  assert.deepEqual(mounted, Object.keys(TOOLS).map(tool => `/v1/${tool}`))
  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8')
  assert.ok(source.indexOf('app.use(auth.middleware(db))') < source.indexOf("require('./routes/hosted-tools').mount"))
})
test('every provider response is metered before output parsing; web searches are metered too', async () => {
  const writes = []
  await runTool({ query: async (sql, params) => { writes.push(params); return { rows: [] } } }, { tool: 'word-study', input: {}, accountId: 'acct', requestId: 'request' }, {
    createClient: () => ({ messages: { create: async () => ({ usage: { input_tokens: 100, output_tokens: 50, server_tool_use: { web_search_requests: 2 } } }) } }),
    operation: async (_input, client) => { await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 1800 }); assert.equal(writes.length, 2); return {} },
  })
  assert.equal(writes[0][2], 'hosted-tool.word-study')
  assert.equal(writes[1][4], 0.02)
})
test('missing usage and failed writes prevent further model spending even if pipeline catches the error', async () => {
  for (const missingUsage of [true, false]) {
    let calls = 0
    await assert.rejects(runTool({ query: async () => { throw new Error('ledger failed') } }, { tool: 'word-study', input: {}, requestId: 'request' }, {
      createClient: () => ({ messages: { create: async () => { calls++; return { usage: missingUsage ? null : { input_tokens: 10, output_tokens: 20 } } } } }),
      operation: async (_input, client) => { for (let i = 0; i < 4; i++) { try { await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 1800 }) } catch {} } return {} },
    }), error => error.code === 'USAGE_ACCOUNTING_FAILED')
    assert.equal(calls, 1)
  }
})
test('moved prompt operations preserve models and response shapes', async () => {
  const expected = { 'word-study': ['claude-opus-4-8'], 'eisegesis-check': ['claude-sonnet-4-6'], 'get-cross-refs': ['claude-sonnet-4-6'], 'draft-sermon': ['claude-sonnet-4-6', 'claude-sonnet-4-6', 'claude-opus-4-8'], 'series-synthesize': ['claude-opus-4-8'], 'mission-brief': ['claude-sonnet-4-6'] }
  for (const [tool, models] of Object.entries(expected)) {
    const calls = []
    const result = await operations[tool](payloads[tool], { messages: { create: async params => { calls.push(params); return { content: [{ type: 'text', text: '{"result":true}' }] } } } })
    assert.deepEqual(calls.map(call => call.model), models)
    // The flag check also reports how much of the manuscript it read.
    assert.deepEqual(result, tool === 'eisegesis-check' ? { result: true, checkedChars: payloads[tool].manuscriptText.length } : { result: true })
    assert.ok(calls.every(call => call.messages[0].content.length > 0))
    if (tool === 'draft-sermon') {
      assert.equal(calls.filter(c => c.tools).length, 0)
      for (const call of calls.filter(c => c.tools)) assert.equal(call.tools[0].max_uses, 2)
    }
  }
})

test('group generation and save keep verification, model ceilings and per-pass metering', async () => {
  const { fixture } = require('../../electron/groupguide/test-fixture')
  for (const tool of ['group-guide-generate', 'group-guide-save']) {
    const calls = [], writes = []
    const packet = fixture()
    const output = await runTool({ query: async (_sql, params) => { writes.push(params); return { rows: [] } } }, {
      tool, input: { analysis: { reference: packet.reference, passageText: 'The devil was thrown into the lake of fire.' }, guide: packet }, requestId: 'guide-test',
    }, { createClient: () => ({ messages: { create: async params => {
      calls.push(params)
      return { content: [{ type: 'text', text: JSON.stringify(packet) }], usage: { input_tokens: 100, output_tokens: 100 } }
    } } }) })
    assert.equal(output.modelCalls, tool.endsWith('generate') ? 2 : 1)
    assert.equal(writes.length, output.modelCalls)
    assert.equal(output.result.verification.status, 'verified')
    assert.ok(calls.every(call => call.model === 'claude-opus-4-8' && call.max_tokens === 16000))
  }
})
test('commentary is grounded in server retrieval and never synthesizes a missing source', async () => {
  const vm = require('node:vm')
  const { createRequire } = require('node:module')
  const filename = path.join(__dirname, 'hosted-tool-prompts.js')
  const requireHere = createRequire(filename)
  const source = { citationId: 'SRC:source:chunk', author: 'Author', title: 'Work', publicationYear: '1800', locator: 'John 3:16', excerpt: 'God loves the world.', rightsTier: 'public_domain' }
  for (const hasSources of [false, true]) {
    const context = { module: { exports: {} }, require: name => name === './commentary' ? { retrieveCommentary: async () => ({ status: hasSources ? 'grounded' : 'no_result', sources: hasSources ? [source] : [] }) } : requireHere(name) }
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context)
    let calls = 0
    const result = await context.module.exports.operations['fetch-commentary']({ reference: 'John 3:16' }, { messages: { create: async params => {
      calls++
      assert.equal(params.model, 'claude-sonnet-4-6')
      assert.match(params.messages[0].content, /SRC:source:chunk/)
      return { content: [{ type: 'text', text: JSON.stringify({ voices: [{ name: 'Author', era: '1800', claims: [{ text: 'God loves.', provenance: 'THEOLOGICAL SYNTHESIS', citationIds: ['SRC:source:chunk'] }] }], convergence: null, divergence: null }) }] }
    } } })
    assert.equal(calls, hasSources ? 1 : 0)
    assert.equal(result.status, hasSources ? 'grounded' : 'no_result')
  }
})
test('an ambiguous provider disconnect retains uncertainty and stops pipeline retries', async () => {
  let calls = 0
  await assert.rejects(runTool({}, { tool: 'word-study', input: {}, requestId: 'disconnect' }, {
    createClient: () => ({ messages: { create: async () => { calls++; throw new TypeError('connection lost') } } }),
    operation: async (_input, client) => { for (let i = 0; i < 4; i++) { try { await client.messages.create({ model: 'claude-opus-4-8', max_tokens: 1800 }) } catch {} } return {} },
  }), error => error.code === 'USAGE_ACCOUNTING_FAILED')
  assert.equal(calls, 1)
})
test('server image includes the complete local hosted route require graph', () => {
  const { checkDockerGraph, excludedByRules, IGNORE_FILES } = require('../../scripts/check-docker-graph.cjs')
  const files = checkDockerGraph()
  for (const file of [
    'electron/groupguide/index.js',
    'electron/plainread/hosted-tool-input.js',
    'electron/plainread/bible-reference.mjs',
    'electron/plainread/bible-books.json',
    'server/src/mobile.js',
    'resources/theology-retrieval/library.sqlite3',
    'resources/theology-retrieval/bundle-manifest.json',
  ]) assert.ok(files.includes(file), file)
  assert.deepEqual(IGNORE_FILES, ['.dockerignore', '.railwayignore'])
  assert.equal(require('../package.json').engines.node, '>=22.12.0')
  assert.equal(excludedByRules('server/src/mobile.js', ['./server/src/mobile.js']), true)
  assert.equal(excludedByRules('server/src/mobile.js', ['./server/src/mobile.js', '!./server/src/mobile.js']), false)
})
test('a commentary miss consumes no monthly unit and replays the no-source result', async () => {
  const h = harness('fetch-commentary', { modelCalls: 0 })
  const result = await h.invoke()
  assert.equal(result.statusCode, 200)
  assert.equal(h.counts.released, 0)
  assert.deepEqual((await h.invoke()).body, result.body)
  assert.equal(h.counts.claims, 1)
})

test('valid oversized input is refused before any reservation', async () => {
  const h = harness('word-study')
  const req = h.request()
  req.body.input = { ...req.body.input, clauseText: 'x'.repeat(60_000) }
  assert.equal((await h.invoke(req)).statusCode, 413)
  assert.equal(h.counts.claims, 0)
})
test('same request ID and input across two real routes conflict rather than replay', async () => {
  const rows = new Map()
  const first = harness('draft-sermon', { rows })
  const second = harness('mission-brief', { rows })
  const input = { analysis: { reference: 'John 3:16' } }
  const a = first.request(); a.body.input = input
  const b = second.request(); b.body.input = input
  assert.equal((await first.invoke(a)).statusCode, 200)
  assert.equal((await second.invoke(b)).body.error, 'REQUEST_ID_REUSED')
  assert.equal(second.counts.models, 0)
})
test('consent gate uses the injected shared version, not a stale literal', async () => {
  const handler = buildHandler({ tool: 'word-study', AI_PROCESSING_CONSENT_VERSION: 'future-consent' })
  const req = harness('word-study').request()
  const res = { status(n) { this.statusCode = n; return this }, json(body) { this.body = body; return this } }
  await handler(req, res)
  assert.equal(res.body.error, 'AI_CONSENT_REQUIRED')
})
test('unused profile extraction route is not registered', () => {
  assert.equal(TOOLS['profile-extract-insights'], undefined)
})

test('Cole pricing ruling is explicit for every retained tool', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(TOOLS).map(([name, tool]) => [name, tool.studyCost])), {
    'word-study': 0, 'eisegesis-check': 0, 'get-cross-refs': 0,
    'draft-sermon': 1, 'fetch-commentary': 0, 'group-guide-generate': 1,
    'group-guide-save': 1, 'series-synthesize': 0, 'mission-brief': 0,
  })
})

test('missing expected consent fails closed even when request omits it', async () => {
  const handler = buildHandler({ tool: 'word-study' })
  const req = harness('word-study').request(); delete req.body.aiConsentVersion
  const res = { status(n) { this.statusCode = n; return this }, json(body) { this.body = body; return this } }
  await handler(req, res)
  assert.equal(res.body.error, 'AI_CONSENT_REQUIRED')
})
test('actual index mount wires the shared consent version into reachable handlers', async () => {
  const vm = require('node:vm')
  const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8')
  const statement = source.split('\n').find(line => line.startsWith("require('./routes/hosted-tools').mount"))
  const handlers = new Map()
  vm.runInNewContext(statement, {
    require: () => ({ mount }), app: { post: (url, fn) => handlers.set(url, fn) }, db: {}, route: fn => fn,
    AI_PROCESSING_CONSENT_VERSION: 'future-shared-consent', sendAskClaimRefusal() {}, sendIdempotentResult() {},
  })
  const handler = handlers.get('/v1/word-study')
  const req = harness('word-study').request()
  const res = { status(n) { this.statusCode = n; return this }, json(body) { this.body = body; return this } }
  await handler(req, res); assert.equal(res.body.error, 'AI_CONSENT_REQUIRED')
  req.body.aiConsentVersion = 'future-shared-consent'; req.body.input = {}
  await handler(req, res); assert.equal(res.body.error, 'INVALID_INPUT')
})
test('daily refusal describes the actual bucket', async () => {
  for (const [tool, label, limit] of [['word-study', 'Light tool', 100], ['draft-sermon', 'Draft Sermon and Group Guide', 20], ['eisegesis-check', 'Watchdog check', 150]]) {
    const response = await harness(tool, { refusal: { reason: 'daily-limit' } }).invoke()
    assert.equal(response.statusCode, 429)
    assert.match(response.body.headline, new RegExp(label))
    assert.match(response.body.message, new RegExp(`${limit}-per-day`))
    assert.doesNotMatch(response.body.message, /questions/)
  }
})
test('heavy tools settle their monthly unit even if a faulty engine reports zero calls', async () => {
  const h = harness('draft-sermon', { modelCalls: 0 })
  assert.equal((await h.invoke()).statusCode, 200)
  assert.equal(h.counts.released, 0)
  assert.equal(h.counts.studySettles.length, 1)
  assert.equal(h.counts.studySettles[0].actualUsd, 0.03)
})
test('every hosted route rejects stale and malformed consent before claiming resources', async () => {
  for (const tool of Object.keys(TOOLS)) for (const version of ['old-version', '', null, 123, true, {}]) {
    const h = harness(tool); const req = h.request(); req.body.aiConsentVersion = version
    const result = await h.invoke(req)
    assert.equal(result.statusCode, 400); assert.equal(result.body.error, 'AI_CONSENT_REQUIRED')
    assert.equal(h.counts.claims, 0); assert.equal(h.counts.models, 0); assert.equal(h.counts.studySettles.length, 0)
  }
})

test('failed study settlement never returns or caches generated output', async () => {
  const h = harness('draft-sermon', { settlement: false })
  const result = await h.invoke()
  assert.equal(result.statusCode, 503)
  assert.equal(result.body.error, 'ACCOUNTING_UNAVAILABLE')
  assert.equal(h.counts.settled, 0)
  assert.equal(h.counts.uncertain, true)
})
test('missing configured consent version fails closed for v1, arbitrary and absent consent', async () => {
  for (const consent of ['operator-ai-processing-v1', 'arbitrary', undefined]) {
    let claims = 0
    const handler = buildHandler({ tool: 'draft-sermon', accounting: { reserveAsk() { claims++; throw new Error('must not claim') } } })
    const res = { status(n) { this.statusCode = n; return this }, json(body) { this.body = body; return this } }
    await handler({ identity: { account: { id: 'acct', plan: 'starter', status: 'active' } }, body: { aiConsentVersion: consent, input: payloads['draft-sermon'], requestId: 'consent-test-0001' } }, res)
    assert.equal(res.statusCode, 400); assert.equal(res.body.error, 'AI_CONSENT_REQUIRED'); assert.equal(claims, 0)
  }
})
for (const tool of ['draft-sermon', 'group-guide-generate', 'group-guide-save']) for (const status of [500, 504, 520]) {
  test(`${tool}: accepted JSON gateway ${status} claims and settles exactly one study`, async () => {
    const h = harness(tool); let attempts = 0
    const data = new Map(); const store = { get: (k,f) => data.get(k) ?? f, set: (k,v) => data.set(k,v) }
    const scope = { module: { exports: {} }, require: require('node:module').createRequire(path.join(__dirname, '../../electron/hosted/client.js')), process: { env: { OPERATOR_API_URL: 'https://fixture.invalid' } }, AbortController, TypeError, TextDecoder,
      setTimeout(fn, ms) { if(ms === 2000) queueMicrotask(fn); return 0 }, clearTimeout() {},
      fetch: async (_, options) => {
        assert.ok(++attempts < 5, 'bounded replay fixture')
        const req = h.request(); req.body = JSON.parse(options.body)
        const res = await h.invoke(req)
        const wireStatus = attempts === 1 ? status : res.statusCode
        return { ok: wireStatus === 200, status: wireStatus, text: async () => JSON.stringify(attempts === 1 ? { message: 'upstream gateway timeout', traceId: 'edge-1' } : res.body) }
      },
    }
    require('node:vm').runInNewContext(fs.readFileSync(require('node:path').join(__dirname, '../../electron/hosted/client.js'),'utf8'),scope)
    // Exercise the user retry too if a broken client reports a definite refusal.
    let result
    try { result = await scope.module.exports.tool(store,tool,payloads[tool]) } catch { result = await scope.module.exports.tool(store,tool,payloads[tool]) }
    assert.equal(result.result, tool); assert.equal(attempts,2)
    assert.equal(h.counts.claims,1); assert.equal(h.counts.studySettles.length,1); assert.equal(h.counts.models,1)
  })
}
