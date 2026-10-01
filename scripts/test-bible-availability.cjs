const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const path = require('node:path')
const { createRequire } = require('node:module')
function compile(source) { return ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText }
const translations = { exports: {}, require: createRequire(path.resolve('src/lib/translations.ts')) }
vm.runInNewContext(compile(fs.readFileSync('src/lib/translations.ts', 'utf8')), translations)
const lib = translations.exports

test('YLT metadata and parallel defaults honor NT coverage', () => {
  assert.equal(lib.TRANSLATIONS.find(t => t.id === 'ylt').ntOnly, true)
  for (const ref of ['2 Samuel 7:8-17', 'Genesis 1', 'Malachi 4']) for (const key of ['', 'fake-key']) {
    assert.ok(!lib.parallelDefaults(ref, key).includes('ylt')); assert.ok(lib.parallelDefaults(ref, key).includes('darby'))
  }
  for (const book of require('../electron/plainread/bible-books.json').filter(book => book.testament === 'NT').map(book => book.name)) assert.ok(lib.parallelDefaults(book + ' 1:1').includes('ylt'))
})
test('actual parallel component never requests OT YLT, including switching an existing selection', async () => {
  for (const existing of [null, ['kjv', 'ylt', 'asv']]) {
    const calls = [], states = [], effects = []
    let state = 0
    const scope = { exports: {}, window: { electronAPI: { fetchBible: async args => { calls.push(args); return 'passage' } } }, require: name => {
      if (name === '../../electron/plainread/bible-reference.mjs') return require('../electron/plainread/bible-reference.mjs')
      if (name === '../lib/translations') return lib
      if (name === 'react/jsx-runtime') return { jsx() {}, jsxs() {} }
      if (name === 'react') return { useState: value => { states.push(value); return [state++ === 0 && existing ? existing : value, () => {}] }, useEffect: fn => effects.push(fn), useCallback: fn => fn }
      throw new Error(name)
    } }
    vm.runInNewContext(compile(fs.readFileSync('src/components/ParallelPanel.tsx', 'utf8')), scope)
    scope.exports.ParallelPanel({ reference: '2 Samuel 7:8-17' })
    assert.ok(!states[0].includes('ylt'), 'OT initial defaults must replace YLT')
    for (const effect of effects) effect()
    assert.ok(calls.length >= 3); assert.ok(calls.every(call => call.translation !== 'ylt'))
    assert.ok(calls.some(call => call.translation === 'darby'))
  }
})
test('mobile client rejects OT YLT locally with a typed error', async () => {
  const source = fs.readFileSync('src/mobile/api.ts', 'utf8')
  const start = source.indexOf('export async function fetchPassage('), end = source.indexOf('\nexport async function getMe', start)
  const scope = { exports: {}, isNewTestament: lib.isNewTestament, OperatorApiError: class extends Error { constructor(status, body) { super(body.message); this.code = body.error; this.status = status } }, getEsvKey() { throw new Error('secret forbidden') }, jsonRequest() { throw new Error('network forbidden') }, URLSearchParams }
  vm.runInNewContext(compile(source.slice(start, end)), scope)
  await assert.rejects(scope.exports.fetchPassage('2 Samuel 7:8-17', 'ylt'), e => e.code === 'TRANSLATION_UNAVAILABLE')
  const mobile = fs.readFileSync('src/mobile/MobileApp.tsx','utf8')
  assert.match(mobile, /disabled=\{item.ntOnly && !isNewTestament\(reference\)\}/)
  assert.match(mobile, /availableTranslation\(translation, requestedReference\)/)
  assert.doesNotMatch(mobile, /useEffect\((?:(?!useEffect\()[\s\S])*?setTranslation(?:(?!useEffect\()[\s\S])*?\[reference\]/)
})
test('server mobile rejects OT YLT before any fetch', async () => {
  const { fetchPassage } = require('../server/src/mobile')
  const original = global.fetch; let calls = 0
  global.fetch = async () => { calls++; throw new Error('network forbidden') }
  try { await assert.rejects(fetchPassage({ reference: '2 Samuel 7:8-17', translation: 'ylt' }), e => e.code === 'TRANSLATION_UNAVAILABLE' && e.status === 400); assert.equal(calls, 0) }
  finally { global.fetch = original }
})
test('desktop Bible handler maps every failure to plain text and prevents OT YLT fetch', async () => {
  const source = fs.readFileSync('electron/main.js','utf8')
  const start = source.indexOf("ipcMain.handle('fetch-bible'"), end = source.indexOf('\n})', start) + 3
  let handler, calls = 0, fail
  const scope = { ipcMain: { handle: (_name, fn) => { handler = fn } }, require: createRequire(path.resolve('electron/main.js')), URLSearchParams,
    requireSecret: () => { throw new Error('ESV_TEXT_UNAVAILABLE') }, fetch: async () => { calls++; return fail() } }
  vm.runInNewContext(source.slice(start, end), scope)
  assert.equal((await handler(null, { reference: '2 Samuel 7', translation: 'ylt' })).error, 'TRANSLATION_UNAVAILABLE'); assert.equal(calls, 0)
  for (const failure of [() => { throw new TypeError('fetch failed') }, () => ({ ok: false, status: 404, statusText: 'raw error' }), () => ({ ok: true, json: async () => { throw new Error('bad JSON') } }), () => ({ ok: true, json: async () => ({ error: 'raw provider text' }) }), () => ({ ok: true, json: async () => ({ text: '' }) })]) {
    fail = failure
    const result = await handler(null, { reference: 'John 3', translation: 'kjv' })
    assert.equal(result.error, 'BIBLE_UNAVAILABLE'); assert.match(result.message, failure.toString().includes('fetch failed') ? /Cannot reach the internet/ : /Could not load this Bible passage/); assert.doesNotMatch(result.message, /raw|remote method/)
  }
  assert.equal((await handler(null, { reference: 'John 3', translation: 'esv' })).error, 'ESV_TEXT_UNAVAILABLE')
})
test('preload strips unexpected fetch-bible IPC failures and preserves typed known messages', async () => {
  let api, result = { error: 'TRANSLATION_UNAVAILABLE', message: 'YLT is available for the New Testament only.' }
  vm.runInNewContext(fs.readFileSync('electron/preload.js','utf8'), { process: { platform: 'test' }, require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value } }, ipcRenderer: { invoke: async () => { if (result) return result; throw new Error("Error invoking remote method 'fetch-bible': raw error") } } }) })
  await assert.rejects(api.fetchBible({}), e => e.code === 'TRANSLATION_UNAVAILABLE' && !/remote method/.test(e.message))
  result = null
  await assert.rejects(api.fetchBible({}), e => /Could not load this Bible passage/.test(e.message) && !/remote method/.test(e.message))
})

test('shared canonical/abbreviated and mixed-reference table agrees across all runtimes', () => {
  const { translationUnavailable } = require('../electron/plainread/bible-availability')
  const cases = [
    ['Rom 8:1',true], ['1 Cor 13',true], ['Jn 3:16',true], ['Rom. 8:1',true], ['1Cor. 13',true], ['II Tim. 3',true], ['3 Jn 1:1',true], ['1 Pet 2',true], ['2 Thess. 3',true], ['Rev 22',true], ['Phil. 2',true], ['Heb 11',true], ['James 1',true], ['John 1:1; Rom 8:1',true], ['John 1:1, 3:16',true],
    ['John 1:1; Genesis 1:1',false], ['Jn 1, Gen 2',false], ['Gen 1',false], ['1 Sam. 2',false], ['2 Chr 3',false], ['Song of Solomon 2',false], ['Ps. 23',false], ['Mal 4',false], ['',false], ['Unknown 3',false], ['John 1;Unknown 2',false], ['Genesis 1; John 1',false],
  ]
  for (const [ref, expected] of cases) { assert.equal(lib.isNewTestament(ref), expected, ref); assert.equal(translationUnavailable(ref, 'ylt'), !expected, ref) }
  const books = require('../electron/plainread/bible-books.json'); assert.equal(books.length, 66)
  for (const book of books) for (const name of [book.name, ...book.aliases]) assert.equal(lib.isNewTestament(name + ' 1:1'), book.testament === 'NT', name)
})
test('ParallelPanel renders disabled and annotated YLT for OT and enabled YLT for NT', () => {
  for (const [reference, disabled] of [['Genesis 1',true], ['Rom. 8',false]]) {
    const jsx = (type, props) => ({ type, props }); const scope = { exports: {}, require: name => {
      if (name === '../../electron/plainread/bible-reference.mjs') return require('../electron/plainread/bible-reference.mjs')
      if (name === '../lib/translations') return lib
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
      if (name === 'react') return { useState: v => [v, () => {}], useEffect() {}, useCallback: fn => fn }
      throw new Error(name)
    } }
    vm.runInNewContext(compile(fs.readFileSync('src/components/ParallelPanel.tsx','utf8')), scope)
    const tree = scope.exports.ParallelPanel({ reference }); const nodes = []
    function walk(n) { if (Array.isArray(n)) return n.forEach(walk); if (n?.props) { nodes.push(n); walk(n.props.children) } }; walk(tree)
    const button = nodes.find(n => n.type === 'button' && n.props.children?.[0] === 'YLT')
    assert.ok(button); assert.equal(Boolean(button.props.disabled), disabled)
    assert.equal(button.props.children.join(''), disabled ? 'YLT (NT)' : 'YLT')
  }
})
test('PassageInput applies NT availability to its selector and resets stale selection', () => {
  for (const [reference, disabled] of [['Genesis 1',true], ['1 Cor 13',false]]) {
    const jsx = (type, props) => ({ type, props }); let i = 0; const effects = []; const updates = []
    const scope = { exports: {}, require: name => {
      if (name === '../../electron/plainread/bible-reference.mjs') return require('../electron/plainread/bible-reference.mjs')
      if (name === '../lib/translations') return lib
      if (name === '../lib/reference') return { formatReference: v => v }
      if (name === '../lib/apiErrors') return { friendlyApiErrorText: String }
      if (name === '../theme') return { BASE: {}, FONT: {} }
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
      if (name === 'react') return { useState: v => [i++ === 0 ? reference : v, next => updates.push(next)], useEffect: fn => effects.push(fn) }
      throw new Error(name)
    } }
    vm.runInNewContext(compile(fs.readFileSync('src/components/PassageInput.tsx','utf8')), scope)
    const tree = scope.exports.PassageInput({ onAnalyze() {}, loading: false }); const nodes = []
    function walk(n) { if (Array.isArray(n)) return n.forEach(walk); if (n?.props) { nodes.push(n); walk(n.props.children) } }; walk(tree)
    const button = nodes.find(n => n.type === 'button' && n.props.children?.[0] === 'YLT')
    assert.ok(button); assert.equal(Boolean(button.props.disabled), disabled)
    for(const effect of effects) effect()
    assert.equal(updates.filter(value => typeof value === 'function').length, 0, 'typing must not reset the selected translation')
  }
})
