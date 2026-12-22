const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const compile = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText
const jsx = (type, props) => ({ type, props })
function nodes(tree) { const result = []; function walk(n) { if (Array.isArray(n)) n.forEach(walk); else if(n?.props) { result.push(n); walk(n.props.children) } } walk(tree); return result }
function hooks() {
  let index = 0; const values = []
  return { reset() { index = 0 }, useState(value) { const i = index++; if (!(i in values)) values[i] = value; return [values[i], v => { values[i] = typeof v === 'function' ? v(values[i]) : v }] }, useEffect() {}, useRef: value => ({ current: value }), useCallback: fn => fn }
}
const errors = { exports: {}, require: () => ({ OFFER_TAG: '__OPERATOR_OFFER__' }) }
vm.runInNewContext(compile(fs.readFileSync('src/lib/apiErrors.ts','utf8')), errors)
// The tile's real helpers, so a new one can never be missing from this scope.
const watchdog = { exports: {}, require: () => require('../electron/plainread/watchdog-input.json') }
vm.runInNewContext(compile(fs.readFileSync('src/lib/watchdog.ts','utf8')), watchdog)
function draft(api, initialText = 'Manuscript '.repeat(12), watchdogCache = { begin: async () => ({ hash: 'test-hash', state: 'new' }), finish() {} }) {
  const source = fs.readFileSync('src/components/Desk.tsx','utf8')
  const start = source.indexOf('function DraftCardNode('), end = source.indexOf('\n// ──', start)
  const h = hooks()
  const scope = { ...h, exports: {}, require: () => ({ jsx, jsxs: jsx }), useCardDims: () => ({ w: 600,h: 500 }), CARD_W: 600, CARD_H_BOT: 500, BASE: {}, FONT: {}, NodeResizer: 'resizer',
    ...watchdog.exports, createWatchdogCache: () => watchdogCache, friendlyApiErrorText: errors.exports.friendlyApiErrorText,
    DRAFT_STAGES: ['Starting'], draftToText: String, setTimeout: () => 0, clearTimeout() {}, window: { electronAPI: api } }
  vm.runInNewContext(compile(source.slice(start,end) + '\nexports.render = DraftCardNode'), scope)
  return () => { h.reset(); return scope.exports.render({ data: { initialText, analysis: { reference: 'John 1' } } }) }
}
test('Desk manual FLAG CHECK bypasses cached automatic check and errors are visible and friendly', async () => {
  let args
  const render = draft({ flagManuscript: async value => { args = value; throw new Error('__OPERATOR_OFFER__{"status":402,"message":"Choose a plan"}') } })
  const button = nodes(render()).find(n => n.props.children === 'FLAG CHECK')
  assert.ok(button); assert.equal(button.props.className, 'nodrag'); await button.props.onClick()
  assert.equal(args.manual, true)
  const alert = nodes(render()).find(n => n.props.role === 'alert'); assert.ok(alert)
  assert.match(alert.props.children, /Choose a plan/); assert.doesNotMatch(alert.props.children, /__OPERATOR|remote method/)
  assert.equal(fs.existsSync('src/components/SermonDraft.tsx'), false)
})
test('Desk FLAG CHECK is disabled with an explanation below the 80-character server minimum', () => {
  const button = nodes(draft({ flagManuscript: async () => ({ flags: [] }) }, 'Too short')()).find(n => n.props.children === 'FLAG CHECK')
  assert.ok(button); assert.equal(button.props.disabled, true); assert.match(button.props.title, /at least 80 characters/i)
  const ready = nodes(draft({ flagManuscript: async () => ({ flags: [] }) }, 'x'.repeat(80))()).find(n => n.props.children === 'FLAG CHECK')
  assert.equal(ready.props.disabled, false)
})
test('Desk draft generation renders 429/402/413/offline errors without raw IPC text', async () => {
  for (const error of ['__OPERATOR_OFFER__{"status":429,"message":"429 Too many requests"}', '__OPERATOR_OFFER__{"status":402,"message":"Choose a plan"}', '413', 'Cannot reach the internet']) {
    const render = draft({ draftSermon: async () => { throw new Error("Error invoking remote method 'draft-sermon': " + error) } })
    await nodes(render()).find(n => n.type === 'button' && n.props.children === '↺ REGENERATE').props.onClick()
    const alert = nodes(render()).find(n => n.props.role === 'alert'); assert.ok(alert)
    assert.doesNotMatch(alert.props.children, /__OPERATOR|remote method/)
  }
})
test('Mission Brief routes failures through the human error formatter', async () => {
  const s = fs.readFileSync('src/components/PreachChecklist.tsx','utf8'); const start = s.indexOf('  async function generateBrief()'), end = s.indexOf('  function copyBrief()',start)
  for (const error of ['__OPERATOR_OFFER__{"status":402,"message":"Choose a plan"}', '429 rate limit', '413', 'Cannot reach the internet']) {
    let displayed
    const scope = { analysis: {}, briefLoading: false, savedDraft: '', apiKey: '', setBriefLoading() {}, setBrief() {}, setBriefError: v => displayed=v, friendlyApiErrorText: errors.exports.friendlyApiErrorText, window: { electronAPI: { missionBrief: async () => { throw new Error("Error invoking remote method 'mission-brief': " + error) } } } }
    vm.runInNewContext(compile(s.slice(start,end)), scope); await scope.generateBrief()
    assert.ok(displayed); assert.doesNotMatch(displayed, /__OPERATOR|remote method/)
  }
})
test('History renders both fixed layers through body portal, above blurred header', () => {
  const h = hooks(), body = {}, portals = []
  const scope = { exports: {}, document: { body }, require: name => {
    if (name === 'react') return h
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx }
    if (name === 'react-dom') return { createPortal: (child, target) => { portals.push({child,target}); return { type: 'portal' } } }
    if (name === 'motion/react') return { motion: { div: 'div' }, AnimatePresence: 'presence' }
    if (name === '../theme') return { BASE: {} }
    throw new Error(name)
  } }
  vm.runInNewContext(compile(fs.readFileSync('src/components/HistoryPanel.tsx','utf8')), scope)
  function render() { h.reset(); return scope.exports.HistoryPanel({ onLoad() {} }) }
  nodes(render()).find(n => n.type === 'button').props.onClick(); portals.length = 0; render()
  assert.equal(portals.length, 1); assert.equal(portals[0].target, body)
  const layers = nodes(portals[0].child).filter(n => n.props.style?.position === 'fixed')
  assert.equal(layers.length, 2); for(const n of layers) assert.ok(n.props.style.zIndex > 60)
  const drawer = layers.find(n => n.props.style.width === 320); assert.equal(drawer.props.style.top, 0); assert.equal(drawer.props.style.bottom, 0)
})
test('all Plain Read catch sites retain reading-specific wording (no one-match regex gap)', () => {
  const source = fs.readFileSync('src/App.tsx','utf8')
  const calls = [...source.matchAll(/setPlainError\(friendlyApiError\(([^\n]+)\)\)/g)]
  assert.equal(calls.length, 2); for(const call of calls) assert.equal(call[1], "e, 'plain-read'")
})
test('Temple interactive region opts out of React Flow node dragging and wheel pan', () => {
  const source = fs.readFileSync('src/components/WorshipStructure.tsx','utf8')
  assert.match(source, /ref=\{containerRef\}\s+className="nowheel nodrag"/)
})
test('Series synthesis renders friendly 429, 413 and offline alerts with working retry', async () => {
  for (const failure of ['429 Too many requests','413','offline']) {
    const h=hooks();let calls=0
    const selected={id:'series',name:'Series',description:'',passages:[{reference:'John 1',mainTheme:'',biblicalThemes:[]},{reference:'John 2',mainTheme:'',biblicalThemes:[]}]}
    let stateIndex=0
    const scope={exports:{},window:{electronAPI:{seriesSynthesize:async()=>{calls++;throw new Error(failure)}}},require:name=>{
      if(name==='react')return {...h,useState:value=>h.useState(stateIndex++===1?selected:value)}
      if(name==='react/jsx-runtime')return {jsx,jsxs:jsx}
      if(name==='motion/react')return {motion:{div:'div'},AnimatePresence:'presence'}
      if(name==='../theme')return {BASE:{},FONT:{}}
      if(name==='../lib/apiErrors')return errors.exports
      throw new Error(name)
    }}
    vm.runInNewContext(compile(fs.readFileSync('src/components/SeriesPanel.tsx','utf8')),scope)
    const render=()=>{h.reset();stateIndex=0;return scope.exports.SeriesPanel({isOpen:true,onClose(){},currentAnalysis:null,apiKey:''})}
    await nodes(render()).find(n=>n.type==='button'&&n.props.children==='◈ SYNTHESIZE SERIES ARC').props.onClick()
    const alert=nodes(render()).find(n=>n.props.role==='alert');assert.ok(alert)
    assert.match(alert.props.children[0],/Too many requests|too large|Cannot reach/)
    await nodes(alert).find(n=>n.props.children==='Retry').props.onClick();assert.equal(calls,2)
  }
})
test('Commentary errors use the common formatter', async () => {
  const source=fs.readFileSync('src/components/CommentaryPanel.tsx','utf8')
  assert.match(source,/setError\(friendlyApiErrorText\(e\)\)/)
})
test('History drawer controls are outside window dragging', () => {
  const source=fs.readFileSync('src/components/HistoryPanel.tsx','utf8')
  assert.match(source, /<button className="no-drag" onClick=\{\(\) => setOpen\(false\)\}/)
})
test('Commentary maps actual rejected hosted calls through friendly errors', async () => {
 const source=fs.readFileSync('src/components/CommentaryPanel.tsx','utf8');const start=source.indexOf('  async function load()'),end=source.indexOf('\n  }',start)+4
 for(const failure of ['429','413','offline']) {
  let shown
  const scope={data:null,setOpen(){},setLoading(){},setData(){},setError:v=>shown=v,reference:'John 1',passageText:'text',mainTheme:'theme',apiKey:'',friendlyApiErrorText:errors.exports.friendlyApiErrorText,window:{electronAPI:{fetchCommentary:async()=>{throw new Error(failure)}}}}
  vm.runInNewContext(compile(source.slice(start,end)),scope);await scope.load();assert.match(shown,/Too many requests|too large|Cannot reach/)
 }
})
test('PassageInput preserves YLT during typing and selects available translation on submit', async () => {
 const source=fs.readFileSync('src/components/PassageInput.tsx','utf8');const start=source.indexOf('  async function handleFetch()'),end=source.indexOf('  async function handleStudy()',start)
 const translations={exports:{},require:require('node:module').createRequire(require('node:path').resolve('src/lib/translations.ts'))};vm.runInNewContext(compile(fs.readFileSync('src/lib/translations.ts','utf8')),translations)
 for(const [reference,expected] of [['Genesis 1','darby'],['John 1','ylt']]) {
  let selected,sent
  const scope={canFetch:true,reference,translation:'ylt',esvKey:'',setTranslation:v=>selected=v,availableTranslation:translations.exports.availableTranslation,setFetching(){},setFetchError(){},setText(){},setFetchedFor(){},normalizeReference:v=>v,friendlyApiErrorText:errors.exports.friendlyApiErrorText,window:{electronAPI:{fetchBible:async args=>{sent=args;return 'passage'}}}}
  vm.runInNewContext(compile(source.slice(start,end)),scope);await scope.handleFetch();assert.equal(sent.translation,expected);assert.equal(selected,expected)
 }
 assert.doesNotMatch(source,/useEffect\((?:(?!useEffect\()[\s\S])*?setTranslation(?:(?!useEffect\()[\s\S])*?\[reference\]/)
})

test('superseded check returns the watchdog UI to a neutral idle state', async () => {
 const render=draft({flagManuscript:async()=>({error:'WATCHDOG_SUPERSEDED',flags:[]})})
 await nodes(render()).find(n=>n.props.children==='FLAG CHECK').props.onClick()
 const tree=nodes(render())
 assert.ok(!tree.some(n=>typeof n.props.children==='string' && /watchdog off|checking/i.test(n.props.children)))
 assert.equal(tree.find(n=>n.props.children==='FLAG CHECK').props.disabled,false)
})
test('only the newest overlapping watchdog check may update or clear its UI', async () => {
 const pending=[]
 const render=draft({flagManuscript:()=>new Promise((resolve,reject)=>pending.push({resolve,reject}))})
 const click=nodes(render()).find(n=>n.props.children==='FLAG CHECK').props.onClick
 const first=click();await new Promise(setImmediate)
 const superseded=click();await new Promise(setImmediate)
 const latest=click();await new Promise(setImmediate)
 assert.equal(pending.length,3);assert.ok(nodes(render()).some(n=>n.props.children==='checking…'))
 pending[1].resolve({error:'WATCHDOG_SUPERSEDED',flags:[]});await superseded
 assert.ok(nodes(render()).some(n=>n.props.children==='checking…'))
 pending[0].reject(new Error('stale failure'));await first
 let tree=nodes(render())
 assert.ok(tree.some(n=>n.props.children==='checking…'),'stale completion must not clear the newest spinner')
 assert.ok(!tree.some(n=>n.props.role==='alert' || (typeof n.props.children==='string' && /watchdog off/i.test(n.props.children))))
 pending[2].resolve({flags:[]});await latest;tree=nodes(render())
 assert.ok(!tree.some(n=>n.props.children==='checking…' || n.props.role==='alert'))
 assert.equal(tree.find(n=>n.props.children==='FLAG CHECK').props.disabled,false)
})
test('an older slow watchdog hash cannot overtake a newer check', async () => {
 const begins=[],finished=[],sent=[]
 const cache={begin:()=>new Promise(resolve=>begins.push(resolve)),finish:(hash,success)=>finished.push([hash,success])}
 const render=draft({flagManuscript:async payload=>{sent.push(payload.contentHash);return {flags:[]}}},'Manuscript '.repeat(12),cache)
 const click=nodes(render()).find(n=>n.props.children==='FLAG CHECK').props.onClick
 const older=click(),newer=click();assert.equal(begins.length,2)
 begins[1]({hash:'newer-hash',state:'new'});await newer
 begins[0]({hash:'older-hash',state:'new'});await older
 assert.deepEqual(sent,['newer-hash']);assert.ok(finished.some(([hash,success])=>hash==='older-hash'&&!success))
})
test('editing a draft immediately invalidates queued automatic watchdog work', async () => {
 const payloads=[]
 const render=draft({flagManuscript:async payload=>{payloads.push(payload);return {error:'WATCHDOG_SUPERSEDED',flags:[]}}})
 const editor=nodes(render()).find(n=>n.type==='textarea'&&n.props.className==='nowheel nodrag')
 assert.ok(editor);editor.props.onChange({target:{value:'A newly edited manuscript still inside the debounce window. '.repeat(2)}})
 assert.equal(payloads.length,1);assert.equal(payloads[0].notifyOnly,true);assert.equal(payloads[0].watchdogCacheState,'invalidate')
})
test('all four tool error elements have alert semantics', () => {
 for(const [name,content] of [['CrossRefArcs','error'],['PreachChecklist','briefError'],['CommentaryPanel','error'],['GroupGuide','error']]) {
  const source=fs.readFileSync(`src/components/${name}.tsx`,'utf8')
  const ast=ts.createSourceFile(name+'.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let found=false
  function walk(node) {
   if(ts.isJsxElement(node) && node.children.some(c=>ts.isJsxExpression(c)&&c.expression?.getText(ast)===content)) {
    found=true
    assert.ok(node.openingElement.attributes.properties.some(a=>a.name?.text==='role'&&a.initializer?.text==='alert'), name+' error at line '+(ast.getLineAndCharacterOfPosition(node.getStart(ast)).line+1)+' must announce itself')
   }
   ts.forEachChild(node,walk)
  }
  walk(ast);assert.ok(found,name+' error must announce itself')
 }
})
