const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const exportsCache = {}
vm.runInNewContext(ts.transpile(fs.readFileSync('src/lib/watchdog.ts', 'utf8'), { module: ts.ModuleKind.CommonJS }), { exports: exportsCache, require: require('node:module').createRequire(require('node:path').resolve('src/lib/watchdog.ts')), crypto: require('node:crypto').webcrypto, TextEncoder, Uint8Array })
const compile = source => ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 })
const turn = () => new Promise(resolve => setImmediate(resolve))
async function until(predicate, message) {
  for (let i = 0; i < 100; i++) { if (predicate()) return; await turn() }
  assert.fail(message)
}
function loadPreload(handler) {
  let api
  const ipcRenderer = { invoke: handler }
  const scope = {
    require(name) { if (name === 'electron') return { contextBridge: { exposeInMainWorld(_name, value) { api = value } }, ipcRenderer }; return require(name) },
    console, setTimeout, clearTimeout, Date, Promise, JSON, process,
  }
  vm.runInNewContext(fs.readFileSync('electron/preload.js', 'utf8'), scope)
  return api
}
function loadDeskCheck(api, cache = exportsCache.createWatchdogCache()) {
  const source = fs.readFileSync('src/components/Desk.tsx', 'utf8')
  const start = source.indexOf('const checkEisegesis = useCallback(')
  const end = source.indexOf('\n  }, [', start)
  const body = source.slice(start, end) + '\n  })'
  const ui = { checking: false, error: null, off: false, flags: [], coverage: null }
  const scope = {
    watchdogCache: { current: cache }, watchdogIntent: { current: 0 }, watchdogUiGeneration: { current: 0 }, watchdogContextRef: { current: 'history-a\u0000John 3:16' },
    analysis: { reference: 'John 3:16' }, apiKey: '', useCallback: fn => fn,
    setChecking: value => { ui.checking = value }, setError: value => { ui.error = value },
    setWatchdogOff: value => { ui.off = value }, setFlags: value => { ui.flags = typeof value === 'function' ? value(ui.flags) : value },
    setCoverage: value => { ui.coverage = value }, editedAt: { current: 0 },
    checkInput: exportsCache.checkInput, coverageOf: exportsCache.coverageOf, mergeFlags: exportsCache.mergeFlags,
    friendlyApiErrorText: error => String(error?.message || error),
    window: { electronAPI: api },
  }
  vm.createContext(scope)
  vm.runInContext(compile(body + `\nglobalThis.check = checkEisegesis`), scope)
  return { check: scope.check, scope, ui, cache }
}
for (const [file, callback] of [['Desk', 'checkEisegesis']]) {
  test(`${file}: cache descriptors notify preload without repeating completed model work; failures retry`, async () => {
    const source = fs.readFileSync(`src/components/${file}.tsx`, 'utf8')
    let calls = 0, modelCalls = 0, failure = false
    const payloads = []
    const { check, scope } = loadDeskCheck({ flagManuscript: async payload => {
      calls++; payloads.push(payload)
      if (payload.notifyOnly) return { flags: [], error: payload.watchdogCacheState === 'completed' ? 'WATCHDOG_CACHED' : 'WATCHDOG_SUPERSEDED' }
      modelCalls++; return failure ? { error: 'retry' } : { flags: [] }
    } })
    const text = 'A manuscript about the passage. '.repeat(5)
    await check(text)
    await check(text)
    assert.equal(calls, 2); assert.equal(modelCalls, 1)
    assert.equal(payloads[1].watchdogCacheState, 'completed'); assert.equal(payloads[1].notifyOnly, true)
    await Promise.all([check(text + ' changed'), check(text + ' changed')])
    assert.equal(modelCalls, 2)
    failure = true
    await check(text + ' retry')
    failure = false
    await check(text + ' retry')
    assert.equal(modelCalls, 4)
    scope.analysis = { reference: 'Exodus 2' }
    await check(text + ' retry')
    assert.equal(modelCalls, 5, 'same manuscript in Exodus 2 must use its new passage context')
    assert.match(source, /useRef\(createWatchdogCache\(\)\)/)
    assert.match(source, /ticket\.state === 'new'/)
  })
}

test('hash covers exactly the projected server input, including the full-manuscript boundary', async () => {
  const cache = exportsCache.createWatchdogCache()
  const { projectToolInput } = require('../electron/plainread/hosted-tool-input')
  const text = 'x'.repeat(require('../electron/plainread/hosted-tool-input').WATCHDOG_FULL_MAX_CHARS)
  const context = { reference: 'John 3:16', mainTheme: 'Love', phrases: Array.from({ length: 10 }, () => ({ type: 'subject', text: 'a'.repeat(90), unused: true })), unused: 1 }
  const first = await cache.begin(text + 'tail', context)
  const expected = require('node:crypto').createHash('sha256').update(JSON.stringify(projectToolInput('eisegesis-check', { manuscriptText: text, passageContext: context }))).digest('hex')
  assert.equal(first.hash, expected); assert.equal(first.state, 'new'); cache.finish(first.hash, true)
  const completed = await cache.begin(text + 'changed tail', { ...context, unused: 2 })
  assert.equal(completed.hash, expected); assert.equal(completed.state, 'completed')
  assert.equal((await cache.begin('y' + text.slice(1), context)).state, 'new')
  assert.equal((await cache.begin(text, { ...context, mainTheme: 'Changed' })).state, 'new')
})
test('actual Desk cache and preload cancel queued B when automatic content returns A -> B -> A', async () => {
  const ipcPayloads = [], bridgePayloads = []
  let releaseA
  const aResult = new Promise(resolve => { releaseA = resolve })
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') { ipcPayloads.push(payload); return aResult }
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, ui } = loadDeskCheck({ flagManuscript: payload => { bridgePayloads.push(payload); return preload.flagManuscript(payload) } })
  const a = 'A faithful exposition of John three and the new birth. '.repeat(3)
  const b = 'A different manuscript direction about signs and kingdoms. '.repeat(3)
  const firstA = check(a)
  await until(() => ipcPayloads.length === 1, 'A never reached IPC')
  const queuedB = check(b)
  await until(() => bridgePayloads.length === 2, 'B never reached preload')
  const latestA = check(a)
  await until(() => bridgePayloads.length === 3, 'returning A never notified preload')
  let bSettled = false
  queuedB.then(() => { bSettled = true })
  await turn()
  assert.equal(bSettled, true, 'returning A must discard B before A completes')
  assert.equal(ui.checking, true, 'superseded B must not clear the latest A spinner')
  releaseA({ flags: [{ quotedText: 'new birth', type: 'DRIFT' }] })
  await Promise.all([firstA, latestA])
  assert.equal(ipcPayloads.length, 1, 'only A may reach the model')
  assert.equal(ipcPayloads[0].manuscriptText, a)
  assert.equal('notifyOnly' in ipcPayloads[0], false)
  assert.equal('watchdogCacheState' in ipcPayloads[0], false)
  assert.equal(ui.flags[0].quotedText, 'new birth')
  assert.equal(ui.checking, false); assert.equal(ui.off, false)
  await check(a)
  assert.equal(ipcPayloads.length, 1, 'completed A must notify only and never rerun the model')
})
test('a completed A cancels queued B without rerunning A, and stale active C cannot overwrite A UI', async () => {
  const ipcPayloads = [], bridgePayloads = []
  let releaseC
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') {
      ipcPayloads.push(payload)
      if (ipcPayloads.length === 1) return { flags: [{ quotedText: 'grace', type: 'DRIFT' }] }
      if (ipcPayloads.length === 2) return new Promise(resolve => { releaseC = resolve })
      return { flags: [{ quotedText: 'unexpected rerun', type: 'DRIFT' }] }
    }
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, ui } = loadDeskCheck({ flagManuscript: payload => { bridgePayloads.push(payload); return preload.flagManuscript(payload) } })
  const a = 'Grace is central in this completed manuscript exposition. '.repeat(3)
  const c = 'Current active manuscript while the worker is still checking. '.repeat(3)
  const b = 'Queued manuscript that must be canceled before model work. '.repeat(3)
  await check(a)
  assert.equal(ui.flags[0].quotedText, 'grace')
  const activeC = check(c)
  await until(() => ipcPayloads.length === 2, 'C never reached IPC')
  const queuedB = check(b)
  await until(() => bridgePayloads.length === 3, 'B never reached preload')
  let bSettled = false
  queuedB.then(() => { bSettled = true })
  const completedA = check(a)
  let completedASettled = false
  completedA.then(() => { completedASettled = true })
  await until(() => bridgePayloads.length === 4, 'completed A never notified preload')
  await turn()
  const completedWasImmediate = completedASettled
  const bWasDiscarded = bSettled
  assert.equal(bWasDiscarded, true, 'completed A must synchronously discard queued B')
  releaseC({ flags: [{ quotedText: 'Current', type: 'DRIFT' }] })
  await Promise.all([activeC, queuedB, completedA])
  assert.equal(completedWasImmediate, true, 'completed A must resolve without waiting for active C')
  assert.deepEqual(ipcPayloads.map(payload => payload.manuscriptText), [a, c])
  assert.equal(ui.flags[0].quotedText, 'grace', 'stale C must not overwrite the latest completed A view')
  assert.equal(ui.checking, false)
})
test('pending and completed cache observers never finish an entry they do not own', async () => {
  for (const state of ['pending', 'completed']) {
    let finishes = 0
    const cache = { begin: async () => ({ hash: `shared-${state}`, state }), finish() { finishes++ } }
    const { check } = loadDeskCheck({ flagManuscript: async () => ({ flags: [], error: state === 'completed' ? 'WATCHDOG_CACHED' : 'WATCHDOG_SUPERSEDED' }) }, cache)
    await check('This manuscript is long enough for the watchdog ownership test. '.repeat(2))
    assert.equal(finishes, 0, `${state} observer must not release another caller's entry`)
  }
})
test('pending duplicate of queued A attaches to that one request behind active X', async () => {
  const ipcPayloads = [], bridgePayloads = []
  let releaseX, releaseA
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') {
      ipcPayloads.push(payload)
      return new Promise(resolve => { if (ipcPayloads.length === 1) releaseX = resolve; else releaseA = resolve })
    }
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, ui } = loadDeskCheck({ flagManuscript: payload => { bridgePayloads.push(payload); return preload.flagManuscript(payload) } })
  const x = 'Active X is a long manuscript that must complete before queued work. '.repeat(2)
  const a = 'Queued A is the latest manuscript and must execute exactly once. '.repeat(2)
  const activeX = check(x); await until(() => ipcPayloads.length === 1, 'X never reached IPC')
  const ownerA = check(a); await until(() => bridgePayloads.length === 2, 'A was not queued')
  const duplicateA = check(a); await until(() => bridgePayloads.length === 3, 'duplicate A did not attach')
  assert.equal(ipcPayloads.length, 1)
  releaseX({ flags: [{ quotedText: 'Active X', type: 'DRIFT' }] })
  await activeX; await until(() => ipcPayloads.length === 2, 'queued A never reached IPC')
  releaseA({ flags: [{ quotedText: 'Queued A', type: 'DRIFT' }] })
  await Promise.all([ownerA, duplicateA])
  assert.deepEqual(ipcPayloads.map(payload => payload.manuscriptText), [x, a])
  assert.equal(ui.flags[0].quotedText, 'Queued A'); assert.equal(ui.checking, false)
})
test('shared A failure cancels B, releases the owner cache entry, and permits one clean A retry', async () => {
  const ipcPayloads = [], bridgePayloads = []
  let releaseFirstA
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') {
      ipcPayloads.push(payload)
      if (ipcPayloads.length === 1) return new Promise(resolve => { releaseFirstA = resolve })
      return { flags: [{ quotedText: 'faithful retry', type: 'DRIFT' }] }
    }
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, ui } = loadDeskCheck({ flagManuscript: payload => { bridgePayloads.push(payload); return preload.flagManuscript(payload) } })
  const a = 'A manuscript whose shared first watchdog request will fail. '.repeat(2)
  const b = 'B is stale queued content and must stay canceled after A fails. '.repeat(2)
  const firstA = check(a); await until(() => ipcPayloads.length === 1, 'A never reached IPC')
  const queuedB = check(b); await until(() => bridgePayloads.length === 2, 'B was not queued')
  const latestA = check(a); await until(() => bridgePayloads.length === 3, 'latest A did not attach')
  releaseFirstA({ flags: [], error: 'retry' })
  await Promise.all([firstA, queuedB, latestA])
  assert.equal(ipcPayloads.length, 1); assert.equal(ui.off, true)
  await check(a)
  assert.equal(ipcPayloads.length, 2, 'failed A must be retryable as a new owner')
  assert.equal(ui.flags[0].quotedText, 'faithful retry'); assert.equal(ui.off, false)
})
test('orphan pending notifications are neutral, while manual checks still run for pending/completed cache states', async () => {
  let calls = 0
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') { calls++; assert.equal('notifyOnly' in payload, false); assert.equal('watchdogCacheState' in payload, false); return { flags: [] } }
    throw new Error(`unexpected IPC ${name}`)
  })
  const orphan = await preload.flagManuscript({ manuscriptText: 'orphan', contentHash: 'orphan', watchdogCacheState: 'pending', notifyOnly: true })
  assert.equal(orphan.error, 'WATCHDOG_SUPERSEDED'); assert.equal(calls, 0)
  for (const state of ['pending', 'completed']) {
    const cache = { begin: async () => ({ hash: `manual-${state}`, state }), finish() { throw new Error('observer cannot finish') } }
    const { check } = loadDeskCheck(preload, cache)
    await check('Manual checks bypass automatic cache suppression for this manuscript. '.repeat(2), true)
  }
  assert.equal(calls, 2)
})
test('an ineligible newest manuscript invalidates an older in-flight UI result', async () => {
  let release
  const preload = loadPreload(async (name) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') return new Promise(resolve => { release = resolve })
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, ui } = loadDeskCheck(preload)
  const older = check('This eligible older manuscript has a watchdog request in flight. '.repeat(2))
  await until(() => typeof release === 'function', 'older manuscript never reached IPC')
  await check('too short')
  release({ flags: [{ quotedText: 'older', type: 'DRIFT' }] })
  await older
  assert.equal(ui.flags.length, 0); assert.equal(ui.checking, false); assert.equal(ui.off, false)
})
test('switching the reused draft card to another study rejects the old study watchdog result', async () => {
  let release
  const preload = loadPreload(async (name) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') return new Promise(resolve => { release = resolve })
    throw new Error(`unexpected IPC ${name}`)
  })
  const { check, scope, ui } = loadDeskCheck(preload)
  const oldStudy = check('This result belongs only to the original history study and context. '.repeat(2))
  await until(() => typeof release === 'function', 'old study never reached IPC')
  scope.watchdogContextRef.current = 'history-b\u0000Romans 8:1'
  release({ flags: [{ quotedText: 'original history', type: 'DRIFT' }] })
  await oldStudy
  assert.equal(ui.flags.length, 0); assert.equal(ui.off, false)
  assert.match(fs.readFileSync('src/components/Desk.tsx', 'utf8'), /watchdogContextRef\.current !== watchdogContextKey/)
})
test('edit invalidation cancels queued automatic work before the active request completes', async () => {
  const ipcPayloads = []
  let releaseActive
  const preload = loadPreload(async (name, payload) => {
    if (name === 'hosted-enabled') return false
    if (name === 'eisegesis-check') {
      ipcPayloads.push(payload)
      if (ipcPayloads.length === 1) return new Promise(resolve => { releaseActive = resolve })
      return { flags: [] }
    }
    throw new Error(`unexpected IPC ${name}`)
  })
  const active = preload.flagManuscript({ manuscriptText: 'active', contentHash: 'active' })
  await until(() => ipcPayloads.length === 1, 'active request never reached IPC')
  let queuedSettled = false
  const queued = preload.flagManuscript({ manuscriptText: 'obsolete queued', contentHash: 'queued' }).then(result => { queuedSettled = true; return result })
  let invalidationSettled = false
  const invalidation = preload.flagManuscript({ contentHash: 'watchdog-edit:3', watchdogCacheState: 'invalidate', notifyOnly: true }).then(result => { invalidationSettled = true; return result })
  await turn()
  const invalidationWasImmediate = invalidationSettled
  assert.equal(queuedSettled, true)
  releaseActive({ flags: [] })
  const [, , invalidated] = await Promise.all([active, queued, invalidation])
  assert.equal(invalidationWasImmediate, true); assert.equal(invalidated.error, 'WATCHDOG_SUPERSEDED')
  assert.equal(ipcPayloads.length, 1, 'invalidated queued content must never reach IPC')
})
test('server prompt uses the same exported watchdog input limit as wire and cache', async () => {
  const { WATCHDOG_FULL_MAX_CHARS, projectToolInput } = require('../electron/plainread/hosted-tool-input')
  const { operations } = require('../server/src/hosted-tool-prompts')
  const input = { manuscriptText: 'x'.repeat(WATCHDOG_FULL_MAX_CHARS - 1) + 'ZTAIL', passageContext: { reference: 'John 3' } }
  let prompt
  await operations['eisegesis-check'](input, { messages: { create: async args => { prompt = args.messages[0].content; return { content: [{ type: 'text', text: '{"flags":[]}' }] } } } })
  const projected = projectToolInput('eisegesis-check', input).manuscriptText
  assert.equal(projected.length, WATCHDOG_FULL_MAX_CHARS)
  assert.equal(prompt.split('SERMON MANUSCRIPT:\n')[1].split('\n\nIdentify')[0], projected)
})
test('local desktop watchdog imports the shared limit instead of a private 4000 literal', () => {
  const source = fs.readFileSync('electron/main.js', 'utf8')
  assert.match(source, /const \{ WATCHDOG_MAX_CHARS, WATCHDOG_FULL_MAX_CHARS \} = require\('\.\/plainread\/hosted-tool-input'\)/)
  assert.match(source, /manuscriptText\.slice\(0, WATCHDOG_FULL_MAX_CHARS\)/)
})

test('the button sends the whole manuscript; typing sends only the part around the edit', async () => {
  const sent = []
  const { check, scope, ui } = loadDeskCheck({ flagManuscript: async p => { sent.push(p.manuscriptText); return { flags: [], checkedChars: p.manuscriptText.length } } })
  const text = Array.from({ length: 2600 }, (_, i) => `Sentence number ${i}.`).join(' ')
  assert.ok(text.length > 50000 && text.length < 60000)
  scope.editedAt.current = 30000
  await check(text)
  assert.equal(sent[0].length, 4000)
  assert.equal(sent[0], text.slice(29000, 33000), 'the window must contain the edit')
  assert.deepEqual({ ...ui.coverage }, { checked: 4000, total: text.length })
  await check(text, true)
  assert.equal(sent[1], text)
  assert.deepEqual({ ...ui.coverage }, { checked: text.length, total: text.length })
})
test('an un-updated server is never credited with a full check', async () => {
  const { check, ui } = loadDeskCheck({ flagManuscript: async () => ({ flags: [] }) })
  const text = 'A sermon sentence. '.repeat(2000)
  await check(text, true)
  assert.deepEqual({ ...ui.coverage }, { checked: 4000, total: text.length })
})
test('a partial check keeps findings outside its window, and a misquoted finding is not dropped', () => {
  const { mergeFlags } = exportsCache
  const text = 'AAA early problem. ' + 'filler '.repeat(1000) + 'late problem here. It\u2019s the end.'
  const window = text.slice(-4000)
  const merged = mergeFlags([{ quotedText: 'early problem' }, { quotedText: 'late problem here' }], [{ quotedText: "it's the end" }, { quotedText: 'never written' }], window, text)
  assert.deepEqual(Array.from(merged, f => [f.quotedText, Boolean(f.unplaced)]), [['early problem', false], ["it's the end", false], ['never written', true]])
  assert.equal(mergeFlags([{ quotedText: 'early problem' }], [], text, text).length, 0, 'a full check replaces everything')
})
