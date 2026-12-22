// Regression cover for the 1.5.1 fixes: what the reader is told, and what is kept.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const read = f => fs.readFileSync(f, 'utf8')
function load(file) {
  const out = {}
  vm.runInNewContext(ts.transpile(read(file), { module: ts.ModuleKind.CommonJS }), { exports: out, require })
  return out
}
const { summarizeCheck } = load('src/lib/removals.ts')
const plainify = v => JSON.parse(JSON.stringify(v))

test('the server reads the whole manuscript and reports how much it read', async () => {
  const { validateInput } = require('../server/src/hosted-tools')
  const { operations } = require('../server/src/hosted-tool-prompts')
  const { budgetClient } = require('../server/src/model-budget')
  const manuscript = 'The preacher said it\u2019s so. '.repeat(1950) + 'LAST LINE'
  const input = validateInput('eisegesis-check', { manuscriptText: manuscript, passageContext: { reference: 'Isaiah 11', mainTheme: 'x', phrases: [] } })
  assert.equal(input.manuscriptText, manuscript)
  let params
  const provider = { messages: { create: async p => { params = p; return { content: [{ type: 'text', text: '{"flags":[]}' }], usage: {} } } } }
  const result = await operations['eisegesis-check'](input, budgetClient(provider, 'eisegesis-check'))
  assert.match(params.messages[0].content, /LAST LINE/)
  assert.deepEqual(result, { flags: [], checkedChars: manuscript.length })
  provider.messages.create = async () => ({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"flags":[' }], usage: {} })
  await assert.rejects(operations['eisegesis-check'](input, budgetClient(provider, 'eisegesis-check')), /cut off/)
})

test('a real verdict reaches the reader as a removed claim with its reason', () => {
  const { applyVerdicts } = require('../electron/plainread/verify')
  const bad = 'The Greek verb here is an aorist imperative that Paul repeats four times.'
  const keep = 'Paul writes to a church in a Roman colony, and he thanks them for a gift they sent him.'
  const doc = { work: { words: { body: `${keep} ${bad}` } }, unknowns: [] }
  const { doc: out } = applyVerdicts(doc, [{ id: 'c1', step: 'words', text: bad }], [{ id: 'c1', verdict: 'REFUTED', reason: 'No such verb is in the passage.' }])
  assert.equal(out.work.words.body, keep)
  assert.deepEqual(plainify(summarizeCheck(out.verification)), { state: 'done', looked: 1, removals: [
    { where: 'The words, and how the sentence works', claim: bad, reason: 'No such verb is in the passage.', outcome: 'Removed.' }] })
})

test('the summary never invents a check, and hides withheld wording', () => {
  assert.equal(summarizeCheck(null).state, 'none')
  assert.deepEqual(plainify(summarizeCheck({ status: 'failed', checked: 5, notes: [] })), { state: 'incomplete', looked: 5, removals: [] })
  const partial = summarizeCheck({ status: 'failed', checked: 5, notes: [{ verdict: 'REFUTED', action: 'removed', step: 'words', claim: 'A bad claim.', reason: 'No.' }] })
  assert.deepEqual([partial.state, partial.removals.length], ['incomplete', 1], 'an unfinished check must still show what it cut')
  assert.equal(summarizeCheck({ status: 'skipped' }).state, 'none')
  assert.equal(summarizeCheck({ status: 'pending' }).state, 'pending')
  assert.deepEqual(plainify(summarizeCheck({ status: 'ok', checked: 9, notes: [{ verdict: 'CONFIRMED', action: 'kept', claim: 'x' }] })), { state: 'done', looked: 9, removals: [] })
  const r = summarizeCheck({ status: 'ok', checked: 1, notes: [
    { verdict: 'REFUTED', action: 'replaced', step: 'situation.when', claim: 'Written in AD 40.', reason: 'the wording of this finding was withheld \u2014 it used delivery language' },
    { verdict: 'REFUTED', action: 'rejected-rewrite', claim: null, reason: 'internal' }] })
  assert.equal(r.removals.length, 1); assert.equal(r.removals[0].reason, null)
})

test('sermons are stored whole, and an outsized one is refused instead of cut', () => {
  const src = read('electron/main.js')
  const start = src.indexOf('const MAX_SERMON_CHARS'), end = src.indexOf('\n})', start) + 3
  let handler, saved
  const store = { get: () => ({ sermons: [] }), set: (_k, v) => { saved = v } }
  vm.runInNewContext(src.slice(start, end), { ipcMain: { handle: (_n, fn) => { handler = fn } }, store, INITIAL_PROFILE: {}, Date, Error })
  const text = 'w'.repeat(52000)
  handler(null, { title: 'Isaiah 11', text })
  assert.equal(saved.sermons[0].text, text)
  saved = null
  assert.throws(() => handler(null, { title: 'x', text: 'w'.repeat(200001) }), /Split it/)
  assert.equal(saved, null)
})

test('delivery review is offered only on builds that can run it', () => {
  const app = read('src/App.tsx')
  assert.match(app, /\[deliveryReviewOn, setDeliveryReviewOn\] = useState\(false\)/)
  assert.match(app, /setDeliveryReviewOn\(on === false\)/)
  assert.match(app, /\{deliveryReviewOn && <button onClick=\{\(\) => setShowRehearsal/)
  assert.match(app, /deliveryReviewOn \? \[\{ id: 'review'/)
})
