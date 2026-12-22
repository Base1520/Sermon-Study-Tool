const nodeTest = require('node:test')
const test = (name, fn) => nodeTest(name, { timeout: 3000 }, fn)
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const { createRequire } = require('node:module')
const ts = require('typescript')
const store = () => { const data = new Map(); return { get: (k, fallback) => data.get(k) ?? fallback, set: (k,v) => data.set(k,v) } }
const response = (status, body) => ({ status, ok: status < 300, text: async () => typeof body === 'string' ? body : JSON.stringify(body) })
function client(fetch, advance = false, sleepDelays = []) {
  let now = 0; const delays = []; let fetchCount = 0
  const boundedFetch = (...args) => { if (++fetchCount > 500) throw new Error('TEST_REQUEST_OVERFLOW'); return fetch(...args) }
  const scope = { module: { exports: {} }, require: createRequire(path.resolve('electron/hosted/client.js')), process: { env: { OPERATOR_API_URL: 'https://fixture.invalid' } }, fetch: boundedFetch, AbortController, TypeError, TextDecoder,
    Date: { now: () => now, parse: Date.parse }, setTimeout(fn, ms) { delays.push(ms); if (ms <= 2000 || sleepDelays.includes(ms)) queueMicrotask(() => { now += ms; fn() }); else if (advance) queueMicrotask(() => { now += ms; fn() }); return 0 }, clearTimeout() {} }
  vm.runInNewContext(fs.readFileSync('electron/hosted/client.js','utf8'),scope)
  return { ...scope.module.exports, delays, now: () => now }
}
const input = { word: 'love', reference: 'John 3', clauseText: 'God loved', analysis: { reference: 'John 3' } }
for (const status of [502, 503, 504, 500, 520, 529]) test(`endless ${status} has one overall ceiling and keeps retry identity`, async () => {
  for (const name of ['word-study', 'get-cross-refs', 'draft-sermon']) {
    const ids = []; let recovered = false
    const c = client(async (_, options) => { ids.push(JSON.parse(options.body).requestId); if (ids.length > 45) throw new Error('UNBOUNDED'); return recovered ? response(200, { saved: true }) : response(status, status === 503 ? { error: 'UNKNOWN_GATEWAY' } : '<html>gateway</html>') })
    const s = store()
    await assert.rejects(c.tool(s, name, input), error => /server isn't responding/.test(error.message) && (name !== 'draft-sermon' || /won't be charged twice/.test(error.message)))
    assert.equal(ids.length, name === 'draft-sermon' ? 40 : 3)
    assert.ok(c.now() <= (name === 'draft-sermon' ? 900000 : name === 'word-study' ? 450000 : 180000))
    recovered = true; await c.tool(s, name, input); assert.equal(new Set(ids).size, 1)
  }
})
test('mixed statuses and slow attempts stop at 15 minutes, not 40 fresh timeouts', async () => {
  let attempts = 0
  const c = client(async (_, { signal }) => { attempts++; return new Promise((resolve,reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { name: 'AbortError' })))) }, true)
  await assert.rejects(c.tool(store(), 'draft-sermon', input), /won't be charged twice/)
  assert.equal(c.now(), 900000); assert.equal(attempts, 5)
  assert.ok(c.delays.includes(172000), 'final attempt must be clipped to remaining wall time')
})
test('per-model timeouts are owned by the shared TOOLS registry', () => {
  const { TOOLS } = require('../server/src/hosted-tools')
  assert.equal(TOOLS, require('../electron/plainread/hosted-tools-registry').TOOLS)
  for (const [name,spec] of Object.entries(TOOLS)) assert.equal(spec.timeoutMs, spec.studyCost ? 180000 : ['word-study','series-synthesize'].includes(name) ? 150000 : name === 'eisegesis-check' ? 120000 /* reads a whole manuscript */ : 60000)
})
test('M1.3 reconstructed: accepted HTML 504 then replay charges exactly once', async () => {
  const charged = new Set(); let attempts = 0
  const c = client(async (_, options) => { const {requestId} = JSON.parse(options.body); charged.add(requestId); return ++attempts === 1 ? response(504, '<html>lost</html>') : response(200, { saved: true }) })
  assert.equal((await c.tool(store(),'draft-sermon',input)).saved,true)
  assert.equal(attempts,2); assert.equal(charged.size,1)
})
test('light churn never evicts unsettled heavy/analyze; settled then oldest light go first', async () => {
  const s=store(); const c=client(async () => response(502,'<html>lost</html>'))
  await assert.rejects(c.tool(s,'draft-sermon',input))
  const protectedEntry=Object.entries(s.get('operator-pending-model-requests'))[0]
  for(let i=0;i<132;i++) await assert.rejects(c.tool(s,'word-study',{...input,word:String(i)}))
  assert.equal(s.get('operator-pending-model-requests')[protectedEntry[0]].id, protectedEntry[1].id)
  const ledger = Object.fromEntries(Array.from({length:128},(_,i)=>[String(i),{id:String(i),updatedAt:i,protected:true}]))
  s.set('operator-pending-model-requests',ledger)
  await assert.rejects(c.tool(s,'word-study',input),/Too many requests in flight/)
  assert.equal(Object.keys(s.get('operator-pending-model-requests')).length,128)
  ledger['0'].protected=false; ledger['127'].settled=true
  await assert.rejects(c.tool(s,'word-study',input))
  assert.ok(s.get('operator-pending-model-requests')['0']); assert.equal(s.get('operator-pending-model-requests')['127'],undefined)
})
test('analyze non-JSON success is a transport error and preserves its ID', async () => {
  const ids=[];let malformed=true
  const c=client(async (_,o)=>{ids.push(JSON.parse(o.body).requestId);return malformed?response(200,'<html>broken</html>'):response(200,{analysis:{},studyId:'saved'})})
  const s=store();await assert.rejects(c.analyze(s,{text:'text',reference:'John 3'}),TypeError)
  malformed=false;assert.equal((await c.analyze(s,{text:'text',reference:'John 3'})).studyId,'saved');assert.equal(new Set(ids).size,1)
})
function preload(invoke) {
  let api, now=0, account={accountId:'paid',plan:'starter',used:0}
  vm.runInNewContext(fs.readFileSync('electron/preload.js','utf8'), { Date: {now:()=>now,parse:Date.parse}, process:{platform:'test'},require:()=>({contextBridge:{exposeInMainWorld:(_,value)=>api=value},ipcRenderer:{invoke:async(name,payload)=>name==='hosted-enabled'?true:name==='hosted-me'?account:invoke(payload)}}) })
  return {api,advance:ms=>{now+=ms}, account}
}
const refusal = (code,extra={}) => new Error('__OPERATOR_OFFER__'+JSON.stringify({status:429,error:code,...extra}))
test('MODEL_BUSY exponentially backs off without latching; daily limit respects reset and fallback', async () => {
  for(const code of ['MODEL_BUSY','TOOL_DAILY_LIMIT']) {
    let calls=0; const p=preload(async()=>{calls++;throw refusal(code)})
    await p.api.flagManuscript({});assert.equal(calls,1)
    p.advance(14999);await p.api.flagManuscript({});assert.equal(calls,1)
    p.advance(1);await p.api.flagManuscript({});assert.equal(calls,code==='MODEL_BUSY'?2:1)
    if(code==='MODEL_BUSY') {p.advance(29999);await p.api.flagManuscript({});assert.equal(calls,2);p.advance(1);await p.api.flagManuscript({});assert.equal(calls,3)}
    else {p.advance(3600000);await p.api.flagManuscript({});assert.equal(calls,2)}
  }
  let calls=0;const p=preload(async()=>{calls++;throw refusal('TOOL_DAILY_LIMIT',{resetAt:new Date(60000).toISOString()})})
  await p.api.flagManuscript({});p.advance(59999);await p.api.flagManuscript({});assert.equal(calls,1)
  p.advance(1);await p.api.flagManuscript({});assert.equal(calls,2)
})
test('M2.3 reconstructed: recovery runs only newest queued watchdog content, coalescing equal hashes', async () => {
  const seen=[];let release
  const p=preload(async payload=>{seen.push(payload.manuscriptText);if(seen.length===1) await new Promise(r=>release=r);return {flags:[]}})
  await p.api.hostedMe()
  const first=p.api.flagManuscript({manuscriptText:'first'});await new Promise(setImmediate)
  const old=p.api.flagManuscript({manuscriptText:'old'})
  const latest=p.api.flagManuscript({manuscriptText:'latest'})
  const duplicate=p.api.flagManuscript({manuscriptText:'latest'})
  assert.equal(latest,duplicate);release();await Promise.all([first,old,latest,duplicate])
  assert.deepEqual(seen,['first','latest'])
})
test('all parsed Bible books must be NT; shared client/server normalization agrees on 80+ refs', () => {
  const shared=require('../electron/plainread/bible-reference.mjs')
  const server=require('../server/src/mobile')
  const refs=require('../electron/plainread/bible-books.json').flatMap(b=>[b.name+' 1:1',b.name+' 2–3'])
  for(const ref of refs) assert.equal(shared.normalizeReference(ref),server.normalizeReference(ref))
  assert.ok(refs.length>=80)
  for(const join of [' and ',' & ',' ']) {assert.equal(shared.isNewTestament('John 1'+join+'Genesis 2'),false);assert.equal(shared.isNewTestament('John 1'+join+'Romans 2'),true)}
  for(const ref of ['Revelations 1','1st John 1','First John 1','I John 1','Mrk 1']) assert.equal(shared.isNewTestament(ref),true,ref)
  for(const ref of ['John 1 nonsense','John 1 and unknown 2','John 1:???','J']) assert.equal(shared.isNewTestament(ref),false,ref)
})
test('error formatter strips IPC Error prefix and matches status/code, never incidental digits', () => {
 const scope={exports:{},require:()=>({OFFER_TAG:'__OPERATOR_OFFER__'})};vm.runInNewContext(ts.transpile(fs.readFileSync('src/lib/apiErrors.ts','utf8'),{module:ts.ModuleKind.CommonJS}),scope)
 const f=scope.exports.friendlyApiError
 assert.equal(f("Error invoking remote method 'tool': Error: The server isn't responding. Try again in a minute.").detail,"The server isn't responding. Try again in a minute.")
 for(const code of [401,403,429]) {assert.equal(f('trace abc'+code+'xyz').headline,'Could not finish this tool');assert.notEqual(f({status:code,message:'failure'}).headline,'Could not finish this tool')}
})
test('Railway basename patterns apply at any depth, slash patterns stay rooted, unsupported syntax fails closed', () => {
  const {excludedByRailwayRules:ex}=require('./check-docker-graph.cjs')
  assert.equal(ex('nested/server/asset.zip',['*.zip']),true)
  assert.equal(ex('nested/dist/file.js',['dist']),true)
  assert.equal(ex('nested/electron/embedded-key.js',['electron/embedded-key.js']),false)
  assert.equal(ex('electron/embedded-key.js',['electron/embedded-key.js']),true)
  assert.equal(ex('nested/dist/file.js',['/dist']),false)
  assert.throws(()=>ex('file.js',['!file.js']),/Unsupported/)
})
test('untyped legacy ledger IDs are conservatively protected during upgrade', async () => {
 const s=store();s.set('operator-pending-model-requests',Object.fromEntries(Array.from({length:128},(_,i)=>[String(i),'legacy-'+i])))
 const c=client(async()=>{throw new Error('should not fetch')})
 await assert.rejects(c.tool(s,'word-study',input),/Too many requests in flight/)
 assert.equal(s.get('operator-pending-model-requests')['0'],'legacy-0')
})
test('MODEL_BUSY ceiling retains structured 429 for preload backoff and retains request ID', async () => {
 let calls=0;const s=store();const c=client(async()=>{calls++;return response(429,{error:'MODEL_BUSY'})})
 await assert.rejects(c.tool(s,'word-study',input),e=>e.status===429&&e.code==='MODEL_BUSY'&&/server isn't responding/.test(e.message))
 assert.equal(calls,3);assert.equal(Object.keys(s.get('operator-pending-model-requests')).length,1)
})
test('coalescing uses the renderer content hash and returning to active content cancels stale queued work', async () => {
 const seen=[];let release;const p=preload(async payload=>{seen.push(payload.contentHash);await new Promise(r=>release=r);return {flags:[]}})
 await p.api.hostedMe()
 const a=p.api.flagManuscript({manuscriptText:'first',contentHash:'same-projected-input'});await new Promise(setImmediate)
 const b=p.api.flagManuscript({manuscriptText:'old edit',contentHash:'old'})
 const again=p.api.flagManuscript({manuscriptText:'first plus unread tail',contentHash:'same-projected-input'})
 assert.equal(again,a);release();await Promise.all([a,b,again]);assert.deepEqual(seen,['same-projected-input'])
 assert.match(fs.readFileSync('src/components/Desk.tsx','utf8'),/contentHash: ticket\.hash/)
})

test('M2.3 reconstructed entitlement refresh cannot clear daily latch merely because usage changed', async () => {
 let calls=0;const p=preload(async()=>{calls++;throw refusal('TOOL_DAILY_LIMIT')})
 await p.api.hostedMe();await p.api.flagManuscript({});assert.equal(calls,1)
 p.account.used++;await p.api.hostedMe();await p.api.flagManuscript({manuscriptText:'edit'});assert.equal(calls,1)
 p.advance(3600000);await p.api.flagManuscript({});assert.equal(calls,2)
})
test('transient 429 backoff doubles to five minutes and never lasts an hour', async () => {
 let calls=0;const p=preload(async()=>{calls++;throw refusal('OTHER_TRANSIENT')})
 for(const delay of [15000,30000,60000,120000,240000,300000,300000]) {
  await p.api.flagManuscript({});const count=calls
  p.advance(delay-1);await p.api.flagManuscript({});assert.equal(calls,count)
  p.advance(1)
 }
 await p.api.flagManuscript({});assert.equal(calls,8)
})
test('in-progress polling is excluded from the real-error attempt ceiling', async () => {
 for(const [name,budget] of [['word-study',3],['draft-sermon',40]]) {
  let calls=0;const ids=[]
  const replies=[response(409,{error:'REQUEST_IN_PROGRESS'}),response(502,'<html>gateway</html>'),response(503,{error:'UNKNOWN'}),response(429,{error:'MODEL_BUSY'}),response(504,'<html>timeout</html>')]
  const c=client(async(_,o)=>{ids.push(JSON.parse(o.body).requestId);return replies[calls++%replies.length]})
  await assert.rejects(c.tool(store(),name,input),/server isn't responding/)
  assert.equal(calls,budget + Math.ceil(budget / 4));assert.equal(new Set(ids).size,1)
 }
})
test('light attempt timeouts stop within three model-specific budgets including retry delays', async () => {
 for(const [name,timeout] of [['word-study',150000],['get-cross-refs',60000]]) {
  let calls=0;const c=client(async(_,o)=>{calls++;return new Promise((resolve,reject)=>o.signal.addEventListener('abort',()=>reject(Object.assign(new Error('timeout'),{name:'AbortError'}))))},true)
  await assert.rejects(c.tool(store(),name,input),/server isn't responding/)
  assert.equal(calls,3);assert.equal(c.now(),timeout*3);assert.ok(c.delays.includes(timeout-4000))
 }
})
test('analyze ID survives more than 128 light failures and is reused on recovery', async () => {
  const ids=[];let recovered=false
  const c=client(async(url,o)=>{if(url.endsWith('/v1/analyze')) { ids.push(JSON.parse(o.body).requestId); return recovered?response(200,{studyId:'saved'}):response(200,'<html>lost</html>') } return response(502,'gateway') })
  const s=store();const args={text:'text',reference:'John 3'}
  await assert.rejects(c.analyze(s,args))
  for(let i=0;i<132;i++) await assert.rejects(c.tool(s,'word-study',{...input,word:String(i)}))
  recovered=true;await c.analyze(s,args);assert.equal(ids.length,2);assert.equal(ids[0],ids[1])
})
test('concurrent identical heavy calls lease one request ID until every caller finishes', async () => {
  const deliveries=[];const ids=[]
  const c=client(async(_,o)=>new Promise((resolve,reject)=>{ids.push(JSON.parse(o.body).requestId);deliveries.push({resolve,reject})}))
  const s=store()
  const first=c.tool(s,'draft-sermon',input);const second=c.tool(s,'draft-sermon',input)
  await new Promise(setImmediate)
  assert.equal(deliveries.length,2);assert.equal(ids[0],ids[1])
  deliveries[0].resolve(response(200,{result:'first'}));await first
  const third=c.tool(s,'draft-sermon',input);await new Promise(setImmediate)
  assert.equal(ids[2],ids[0],'a sibling still owns the persisted request ID')
  deliveries[1].resolve(response(200,{result:'second'}));deliveries[2].resolve(response(200,{result:'third'}))
  await Promise.all([second,third])
  const fourth=c.tool(s,'draft-sermon',input);await new Promise(setImmediate)
  assert.notEqual(ids[3],ids[0],'the ID clears only after the final live lease settles')
  deliveries[3].resolve(response(200,{result:'fourth'}));await fourth
})
test('a terminal sibling cannot erase an ambiguous analyze request ID', async () => {
  const deliveries=[];const ids=[]
  const c=client(async(_,o)=>new Promise((resolve,reject)=>{ids.push(JSON.parse(o.body).requestId);deliveries.push({resolve,reject})}))
  const s=store(),args={text:'text',reference:'John 3'}
  const first=c.analyze(s,args);const second=c.analyze(s,args);await new Promise(setImmediate)
  deliveries[0].resolve(response(503,{error:'AUTH_UNAVAILABLE'}));await assert.rejects(first,e=>e.code==='AUTH_UNAVAILABLE')
  const third=c.analyze(s,args);await new Promise(setImmediate);assert.equal(ids[2],ids[0])
  deliveries[1].reject(new TypeError('connection lost'));await assert.rejects(second,TypeError)
  deliveries[2].resolve(response(503,{error:'AUTH_UNAVAILABLE'}));await assert.rejects(third,e=>e.code==='AUTH_UNAVAILABLE')
  const recovery=c.analyze(s,args);await new Promise(setImmediate);assert.equal(ids[3],ids[0],'ambiguity retains the ID after all siblings finish')
  deliveries[3].resolve(response(200,{analysis:{},studyId:'saved'}));await recovery
  const fresh=c.analyze(s,args);await new Promise(setImmediate);assert.notEqual(ids[4],ids[0])
  deliveries[4].resolve(response(200,{analysis:{},studyId:'new'}));await fresh
})
test('manual FLAG CHECK refusal does not expose an offer during the following automatic check', async () => {
  let calls=0;const p=preload(async()=>{calls++;throw refusal('TOOL_DAILY_LIMIT')})
  await assert.rejects(p.api.flagManuscript({manual:true}),/__OPERATOR_OFFER__/)
  p.advance(15000)
  const result=await p.api.flagManuscript({manuscriptText:'automatic'})
  assert.equal(result.error,'WATCHDOG_OFF');assert.equal(calls,1)
  assert.doesNotMatch(JSON.stringify(result),/__OPERATOR_OFFER__|TOOL_DAILY_LIMIT/)
})
test('gateway exhaustion backs watchdog off across idle events and permits retry after deadline', async () => {
  let calls=0;const p=preload(async()=>{calls++;throw new Error("The server isn't responding. Try again in a minute.")})
  await p.api.flagManuscript({});assert.equal(calls,1)
  await p.api.flagManuscript({});assert.equal(calls,1)
  p.advance(14999);await p.api.flagManuscript({});assert.equal(calls,1)
  p.advance(1);await p.api.flagManuscript({});assert.equal(calls,2)
})
test('MODEL_BUSY exhaustion wording survives IPC and 503/529 require exact status or code', () => {
  const scope={exports:{},require:()=>({OFFER_TAG:'__OPERATOR_OFFER__'})};vm.runInNewContext(ts.transpile(fs.readFileSync('src/lib/apiErrors.ts','utf8'),{module:ts.ModuleKind.CommonJS}),scope)
  const f=scope.exports.friendlyApiError
  const message="The server isn't responding. Try again in a minute."
  assert.equal(f('__OPERATOR_OFFER__'+JSON.stringify({status:429,error:'MODEL_BUSY',message})).detail,message)
  for(const n of [503,529]) {
    assert.equal(f('trace abc'+n+'xyz').headline,'Could not finish this tool')
    for(const err of [{status:n,message:'failure'},{code:'HTTP_'+n,message:'failure'},String(n)+' failure']) assert.equal(f(err).headline,'Anthropic is overloaded right now')
  }
  for(const code of ['AUTH_UNAVAILABLE','SERVICE_PAUSED','FREE_TIER_PAUSED','ACCOUNTING_UNAVAILABLE']) {
    const detail=`specific ${code} guidance`
    const rendered=f('__OPERATOR_OFFER__'+JSON.stringify({status:503,error:code,message:detail}))
    assert.equal(rendered.detail,detail);assert.notEqual(rendered.headline,'Anthropic is overloaded right now')
  }
})
test('Railway wildcard basenames also match dotfiles and dot directories', () => {
  const {excludedByRailwayRules:ex}=require('./check-docker-graph.cjs')
  for(const file of ['.hidden.zip','nested/.hidden.zip']) assert.equal(ex(file,['*.zip']),true)
  assert.equal(ex('nested/.cache/file',['*cache/']),true)
  assert.equal(ex('nested/.hidden.txt',['*.zip']),false)
})
test('in-progress work can poll beyond 40 replies through 258 seconds with one identity', async () => {
 let calls=0;const ids=[];const c=client(async(_,o)=>{ids.push(JSON.parse(o.body).requestId);return ++calls<=129?response(409,{error:'REQUEST_IN_PROGRESS'}):response(200,{saved:true})})
 assert.equal((await c.tool(store(),'draft-sermon',input)).saved,true)
 assert.equal(calls,130);assert.equal(c.now(),258000);assert.equal(new Set(ids).size,1)
})
test('Retry-After seconds and HTTP dates are honored but clipped to the overall deadline', async () => {
 for(const header of ['7',new Date(7000).toUTCString(),'99999']) {
  let calls=0;const c=client(async()=>++calls===1?{...response(409,{error:'REQUEST_IN_PROGRESS'}),headers:{get:()=>header}}:response(200,{saved:true}),false,[7000,900000])
  if(header==='99999') { await assert.rejects(c.tool(store(),'draft-sermon',input));assert.equal(c.now(),900000);assert.equal(calls,1) }
  else {assert.equal((await c.tool(store(),'draft-sermon',input)).saved,true);assert.equal(c.now(),7000)}
 }
})
test('Retry-After also controls MODEL_BUSY retries', async () => {
 let calls=0;const c=client(async()=>++calls===1?{...response(429,{error:'MODEL_BUSY'}),headers:{get:()=> '7'}}:response(200,{saved:true}),false,[7000])
 assert.equal((await c.tool(store(),'draft-sermon',input)).saved,true);assert.equal(c.now(),7000);assert.equal(calls,2)
})
test('known structured server failures do not become ambiguous gateway retries', async () => {
 const cases=[...[500,504,520].flatMap(status=>['GENERATION_FAILED','SERVER_ERROR'].map(code=>[status,code])),...[ 'AUTH_UNAVAILABLE','SERVICE_PAUSED','FREE_TIER_PAUSED','ACCOUNTING_UNAVAILABLE'].map(code=>[503,code])]
 for(const [status,code] of cases) for(const field of ['error','code']) {
  let calls=0;const c=client(async()=>{calls++;return response(status,{[field]:code})})
  await assert.rejects(c.tool(store(),'draft-sermon',input),e=>e.code===code);assert.equal(calls,1,`${status} ${field}=${code}`)
 }
})
test('manual subscription offer is surfaced once; automatic refusal never resurfaces it', async () => {
 let calls=0,offers=0;const p=preload(async()=>{calls++;throw refusal('UPGRADE_REQUIRED',{status:402})})
 p.api.onHostedToolOffer(()=>offers++)
 await assert.rejects(p.api.flagManuscript({manual:true}),/__OPERATOR_OFFER__/)
 assert.equal(offers,1)
 const result=await p.api.flagManuscript({manuscriptText:'automatic'})
 assert.equal(result.error,'WATCHDOG_OFF');assert.equal(calls,2);assert.equal(offers,1)
})

for (const status of [500, 502, 503, 504, 520]) test(`5xx offer ${status} backs off automatic watchdog`, async () => {
  let calls = 0
  const p = preload(async () => { calls++; throw refusal('SERVER_ERROR', { status }) })
  await p.api.flagManuscript({}); p.advance(14999)
  await p.api.flagManuscript({}); assert.equal(calls, 1)
  p.advance(1); await p.api.flagManuscript({}); assert.equal(calls, 2)
})
for (const manual of [false, true]) test(`account daily spend latch until reset, manual=${manual}`, async () => {
  let calls = 0, offers = 0
  const p = preload(async () => { calls++; throw refusal('ACCOUNT_DAILY_SPEND_LIMIT', { resetAt: new Date(7200000).toISOString() }) })
  p.api.onHostedToolOffer(() => offers++)
  if (manual) await assert.rejects(p.api.flagManuscript({ manual: true }))
  else assert.equal((await p.api.flagManuscript({})).error, 'WATCHDOG_OFF')
  p.advance(15000); await p.api.flagManuscript({}); assert.equal(calls,1)
  p.advance(7184999); await p.api.flagManuscript({}); assert.equal(calls,1)
  p.advance(1); await p.api.flagManuscript({}); assert.equal(calls,2); assert.equal(offers,0)
})
test('account daily refusal maps to plain reset guidance with no upgrade', () => {
  const scope={exports:{},require:()=>({OFFER_TAG:'__OPERATOR_OFFER__'})}
  vm.runInNewContext(ts.transpile(fs.readFileSync('src/lib/apiErrors.ts','utf8'),{module:ts.ModuleKind.CommonJS}),scope)
  const message="You've reached today's limit for AI help. It resets in about 2 hours."
  const text=scope.exports.friendlyApiErrorText(refusal('ACCOUNT_DAILY_SPEND_LIMIT',{message}))
  assert.match(text,/resets in about 2 hours/);assert.doesNotMatch(text,/subscription|upgrade|too fast/i)
})
for (const method of ['analyze','ask','sermonAssist']) for (const [status,body] of [[504,'<html>timeout</html>'],[502,'<html>bad gateway</html>'],[504,{message:'edge timeout'}],[520,{code:'EDGE_FAILURE'}]]) test(`${method}: accepted gateway ${status} keeps one server claim`, async () => {
  const claims = new Map(); let attempts=0, studiesUsed=0, calls=0
  const c = client(async (_, options) => {
    const payload=JSON.parse(options.body); attempts++
    if (!claims.has(payload.requestId)) { claims.set(payload.requestId,{analysis:{},studyId:'saved',answer:'saved'}); calls++; if(method==='analyze') studiesUsed++ }
    return attempts===1 ? response(status,body) : response(200,claims.get(payload.requestId))
  })
  const s=store(), payload={text:'text',reference:'John 3',studyId:'owned',question:'Meaning?',agent:'structure',history:[]}
  await assert.rejects(c[method](s,payload))
  await c[method](s,payload)
  assert.equal(claims.size,1); assert.equal(calls,1);assert.equal(studiesUsed,method==='analyze'?1:0)
})
