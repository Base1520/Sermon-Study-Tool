const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const path = require('node:path')
const meter = require('../server/src/meter')
const { TOOLS } = require('../electron/plainread/hosted-tools-registry')
const day = 86400000
// The fake honours transaction serialization and evaluates the account/window/
// state predicates present in the SQL. Removing the reserved branch changes results.
function database() {
  let now = Date.now(), tail = Promise.resolve()
  const events = [], holds = [], studies = []; let studiesUsed = 0
  const query = async (sql, args = []) => {
    if (/AS account_daily_spend/.test(sql)) {
      assert.match(sql, /account_id = \$1/g)
      assert.match(sql, /at > now\(\) - interval '24 hours'/)
      assert.match(sql, /created_at > now\(\) - interval '24 hours'/)
      const sources = [...events]
      if (/FROM ask_reservation/.test(sql) && /state = 'held'/.test(sql)) sources.push(...holds.filter(x => x.state === 'held' && (!/accounting_uncertain = false/.test(sql) || !x.uncertain)))
      if (/FROM study_reservation/.test(sql) && /state = 'held'/.test(sql)) sources.push(...studies.filter(x => x.state === 'held' && (!/accounting_uncertain = false/.test(sql) || !x.uncertain)))
      return { rows: sources.filter(x => x.account === args[0] && x.at > now - day).map(x => ({ usd: x.usd, expires_at: new Date(x.state === 'held' && /interval '1 minute'/.test(sql) ? Math.min(x.at + day, now + 60000) : x.at + day) })).sort((a,b) => a.expires_at - b.expires_at) }
    }
    if (/SELECT id FROM account/.test(sql)) return { rows: [{ id: args[0] }] }
    if (/SELECT state, request_hash, response/.test(sql)) return { rows: holds.filter(x => x.id === args[0]) }
    if (/SELECT state FROM study_reservation/.test(sql)) return { rows: studies.filter(x => x.id === args[0]) }
    if (/INSERT INTO usage_period/.test(sql)) return { rows: [{ studies_used: ++studiesUsed, allowance:args[3] }] }
    if (/INSERT INTO study_reservation/.test(sql)) { studies.push({ id:args[0],account:args[1],account_id:args[1],usd:args[5],at:now,state:'held',period_start:args[4] }); return {rows:[],rowCount:1} }
    if (/UPDATE study_reservation/.test(sql) && /state = 'settled'/.test(sql)) { const row=studies.find(x=>x.id===args[0]); if(!row || row.state!=='held') return {rows:[],rowCount:0};row.state='settled';return {rows:[row],rowCount:1} }
    if (/UPDATE usage_period/.test(sql)) return {rows:[],rowCount:1}
    if (/SELECT key, value FROM settings/.test(sql)) return { rows: Object.values(require('../server/src/model-admission').MODEL_ADMISSION_SETTING_KEYS).map(key => ({ key, value: '10000' })) }
    if (/FROM model_admission/.test(sql)) return { rows: [{}] }
    if (/FROM settings/.test(sql)) return { rows: [{ value: '10000' }] }
    if (/SUM\(usd\)/.test(sql)) return { rows: [{ reconciled: 0 }] }
    if (/SUM\(reserved_usd\)/.test(sql)) return { rows: [{ in_flight: 0, uncertain: 0 }] }
    if (/COUNT\(\*\)/.test(sql)) return { rows: [{ count: 0 }] }
    if (/INSERT INTO ask_reservation/.test(sql)) { holds.push({ id: args[0], account: args[1], usd: args[4], at: now, state: 'held', request_hash:args[5] }); return { rows: [], rowCount: 1 } }
    if (/UPDATE ask_reservation/.test(sql)) { const row = holds.find(x => x.id === args[0]); row.state = 'settled'; row.response=args[2]; return { rows: [], rowCount: 1 } }
    if (/UPDATE model_admission/.test(sql)) return {rows:[],rowCount:1}
    if (/INSERT INTO model_admission/.test(sql)) return { rows: [], rowCount: 1 }
    throw new Error('Unexpected SQL: ' + sql)
  }
  return { query, events, holds, studies, studiesUsed:()=>studiesUsed, now: () => now, advance: ms => now += ms,
    async connect() { let release; return { async query(sql, args) {
      if (sql === 'BEGIN') return {}
      if (/pg_advisory_xact_lock/.test(sql)) { const prior = tail; tail = new Promise(r => release = r); await prior; return {} }
      if (/^(COMMIT|ROLLBACK)$/.test(sql)) { release?.(); return {} }
      return query(sql, args)
    }, release() {} } },
  }
}
const ask = (db, id, extra = {}) => meter.reserveAsk(db, { id, accountId: 'account-a', recurringAccess: true, dailyLimit: 1000, reserveUsd: 0.08, ...extra })
test('last slot: 3 parallel reservations at $4.90 admit exactly one; other accounts isolated', async () => {
  const db = database(); db.events.push({ account: 'account-a', usd: 4.9, at: db.now() })
  const results = await Promise.all(['a','b','c'].map(id => ask(db,id)))
  assert.equal(results.filter(x => x.ok).length, 1)
  assert.equal(db.holds.length, 1)
  for (const result of results.filter(x => !x.ok)) { assert.equal(result.status, 429); assert.equal(result.body.error, 'ACCOUNT_DAILY_SPEND_LIMIT'); assert.match(result.body.message, /^AI help is temporarily at today's limit\. Recheck in about 1 minute; active requests may still be finishing\.$/); assert.equal(result.body.plans, undefined) }
  assert.equal((await ask(db, 'other', { accountId: 'account-b' })).ok, true)
})
test('reserved plus actual blocks at cap; settlement frees headroom; rolling 24h expiry', async () => {
  const db = database(); db.events.push({ account: 'account-a', usd: 4.5, at: db.now() })
  assert.equal((await ask(db,'full',{ reserveUsd: .5 })).ok, true)
  assert.equal((await ask(db,'blocked')).ok, false)
  await meter.settleAskReservation(db, 'full')
  db.events.push({ account: 'account-a', usd: .01, at: db.now() })
  assert.equal((await ask(db,'refund',{ reserveUsd: .49 })).ok, true)
  db.advance(day - 1); assert.equal((await ask(db,'too-soon')).ok, false)
  db.advance(1); assert.equal((await ask(db,'tomorrow')).ok, true)
})
test('study reservations, uncertain holds and account cap override/disable', async () => {
  const db = database(); db.studies.push({ account: 'account-a', usd: 5, at: db.now(), state: 'held' })
  assert.equal((await ask(db, 'blocked')).ok, false)
  db.studies[0].uncertain = true
  assert.equal((await ask(db, 'uncertain')).ok, true)
  const previous = process.env.OPERATOR_ACCOUNT_DAILY_USD_CAP
  try {
    process.env.OPERATOR_ACCOUNT_DAILY_USD_CAP = '6'
    assert.equal((await ask(db, 'higher')).ok, true)
    process.env.OPERATOR_ACCOUNT_DAILY_USD_CAP = '0'
    assert.equal((await ask(db, 'disabled', { reserveUsd: 100 })).ok, true)
  } finally { if (previous === undefined) delete process.env.OPERATOR_ACCOUNT_DAILY_USD_CAP; else process.env.OPERATOR_ACCOUNT_DAILY_USD_CAP = previous }
})
const index = fs.readFileSync('server/src/index.js', 'utf8')
test('study claim refuses before touching studies; same global lock as ask', async () => {
  const db = database(); db.events.push({ account: 'account-a', usd: 5, at: db.now() })
  const start = index.indexOf('async function claimStudy('), end = index.indexOf('\nfunction sendClaimRefusal', start)
  assert.ok(end > start)
  const scope = { db, meter, modelAdmission: require('../server/src/model-admission') }
  vm.runInNewContext(index.slice(start,end) + '\nglobalThis.claim = claimStudy', scope)
  const result = await scope.claim({ identity: { installId: 'install' } }, { ent: { paying: true }, accountId: 'account-a', modelAdmissionRequest: { id:'study', route:'analyze' } })
  assert.equal(result.body.error, 'ACCOUNT_DAILY_SPEND_LIMIT')
  assert.equal(db.holds.length, 0); assert.equal(db.studies.length, 0)
})
for (const route of ['analyze','quick-study','guided-study','read','ask','sermon-assist', ...Object.keys(TOOLS)]) test(`cap route coverage: ${route}`, async () => {
  if (TOOLS[route]) {
    const source = fs.readFileSync('server/src/routes/hosted-tools.js','utf8')
    assert.match(source, /await accounting\.reserveAsk\(db,/)
    const db = database(); db.events.push({ account:'account-a', usd:5, at:db.now() })
    assert.equal((await ask(db,route,{ modelRoute:'hosted-tool', reserveUsd:TOOLS[route].reserveUsd })).body.error, 'ACCOUNT_DAILY_SPEND_LIMIT')
  } else {
    const source = ['analyze','quick-study','guided-study'].includes(route) ? fs.readFileSync('server/src/routes/generation.js','utf8') : index
    const start = source.indexOf(`app.post('/v1/${route}'`)
    assert.ok(start >= 0)
    const nextMatch = /\n\s*app\.post\(/g; nextMatch.lastIndex = start + 1
    const next = nextMatch.exec(source)?.index ?? -1
    const body = source.slice(start, next < 0 ? undefined : next)
    assert.match(body, route === 'ask' || route === 'sermon-assist' ? /await meter\.reserveAsk\(db,/ : /await claimStudy\(req,/)
    if (route === 'sermon-assist') assert.match(body, /agent/)
    if (route === 'ask') assert.match(body, /scholar/)
  }
})
test('reserveUsd registry literals are pinned independently', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(TOOLS).map(([k,v]) => [k,v.reserveUsd])), { 'word-study':.2, 'eisegesis-check':.3, 'get-cross-refs':.4, 'draft-sermon':1.3, 'fetch-commentary':.4, 'group-guide-generate':2.6, 'group-guide-save':1.3, 'series-synthesize':.2, 'mission-brief':.6 })
})
test('deploy refuses an in-worktree export before copying', () => {
  assert.throws(() => require('./stage-server-deploy.cjs').stage(path.resolve('.server-deploy-stage-test')), /outside/)
  assert.match(fs.readFileSync('server/Dockerfile','utf8'), /^FROM node:22-slim$/m)
  assert.equal(require('../server/package.json').engines.node, '>=22.12.0')
})

test('account spend refusal never enters the upgrade panel parser', () => {
  const ts = require('typescript'), scope = { exports: {} }
  vm.runInNewContext(ts.transpile(fs.readFileSync('src/lib/hostedError.ts','utf8'), { module: ts.ModuleKind.CommonJS }), scope)
  for (const field of ['error','code']) assert.equal(scope.exports.offerFromError('__OPERATOR_OFFER__'+JSON.stringify({ status:429, [field]:'ACCOUNT_DAILY_SPEND_LIMIT', message:'limit' })),null)
  assert.equal(scope.exports.offerFromError('__OPERATOR_OFFER__'+JSON.stringify({status:402,error:'UPGRADE_REQUIRED'})).status,402)
})
test('paid read re-arm ignores account cap', async () => {
  const db = database()
  db.events.push({account:'account-a',usd:5,at:db.now()})
  const query = db.query, connect = db.connect
  let writes = 0, resets = 0, finishes = 0
  db.connect = async () => {
    const client = await connect()
    const original = client.query
    client.query = async (sql,args) => {
      if (/SELECT account_id, reserved_usd/.test(sql)) return { rows: [{account_id:'account-a',reserved_usd:.75}] }
      if (/UPDATE study_reservation/.test(sql)) { writes++; return {rowCount:1} }
      return original(sql,args)
    }
    return client
  }
  const scope = { module:{exports:{}}, require: name => name === './meter' ? meter : name === './model-admission' ? { reserve:async()=>({ok:true}),finish:async()=>{finishes++} } : {resetStudyReadingClaim:async()=>{resets++}} }
  vm.runInNewContext(fs.readFileSync('server/src/read-resume.js','utf8'),scope)
  const result=await scope.module.exports.rideOrResolve(db,'study',{id:'read',accountId:'account-a',route:'read'})
  assert.equal(result.ok,true)
  assert.equal(writes,1);assert.equal(resets,0);assert.equal(finishes,0)
})
test('Round 6 temporary adapter cleans up its own files when the process exits', () => {
  const {spawnSync}=require('node:child_process')
  const result=spawnSync(process.execPath,['-e',"const env=require('./scripts/test-environment.cjs')();require('node:fs').writeFileSync(require('node:path').join(env.TMPDIR,'fixture'),'temporary');console.log(env.TMPDIR)"],{encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  // Another release runner can own the parent directory; each adapter owns only
  // its unique child. A sequential invocation leaves no temporary child behind.
  assert.equal(fs.existsSync(result.stdout.trim()),false)
  for(const name of ['.gitignore','.railwayignore']) assert.ok(fs.readFileSync(name,'utf8').split('\n').includes('.round6-test-tmp/'))
})

function routesFixture() {
  const db=database(), handlers=new Map(), saved=new Map();let modelCalls=0
  const engine={
    ownedStudyAnalysis:async (_db,{studyId})=>saved.get(studyId),
    openStudy:async (_db,{studyId,requestHash})=>saved.set(studyId,{request_hash:requestHash}),
    runAnalyze:async()=>{modelCalls++;return {analysis:{reference:'John 3'}}},
    saveStudyAnalysis:async (_db,{studyId,analysis})=>{saved.get(studyId).analysis=analysis;return true},
    studyCost:async()=>0.01,
    runAsk:async()=>{modelCalls++;return {answer:'answer'}},
    runSermonAssist:async()=>{modelCalls++;return {answer:'agent answer'}},
    isUsageAccountingError:()=>false,
  }
  const requestIdempotency=require('../server/src/request-idempotency')
  const scope={db,meter,engine,requestIdempotency,modelAdmission:require('../server/src/model-admission'),
    app:{post:(url,handler)=>handlers.set(url,handler)},route:fn=>fn,
    entitlementFor:()=>({paying:true,plan:'starter',allowance:100}),billingPeriodFor:()=>({periodStart:'2026-09-01',periodEnd:'2026-10-01'}),
    requireGeneratedStudyAccount:()=>true,checkGenerationInput:()=>{},newStudyId:()=>require('node:crypto').randomUUID(),
    AI_PROCESSING_CONSENT_VERSION:'operator-ai-processing-v1',
    resolveOwnedStudyDocument:async()=>({ok:true,study:{document:{},analysis:{}}}),precheckQuestion:()=>null,
    MAX_ASK_CHARS:60000,FREE_LIFETIME_ASKS:10,MAX_ASKS_PER_DAY:1000,SERMON_AGENT_ROLES:new Set(['exegetical','theological','homiletical','scholar']),
    setInterval:()=>({unref(){}}),clearInterval(){},
  }
  vm.createContext(scope)
  for(const [start,end] of [['async function claimStudy(', '\nfunction sendClaimRefusal'], ['function sendClaimRefusal(', '\nfunction requireGeneratedStudyAccount'], ['function sendAskClaimRefusal(', '\n// allowSynthetic:']]) {
    const a=index.indexOf(start),b=index.indexOf(end,a); assert.ok(a>=0&&b>a)
    vm.runInContext(index.slice(a,b),scope)
  }
  const a=index.indexOf('function describeModelRequest('),b=index.indexOf("app.post('/v1/ask'",a)
  vm.runInContext(index.slice(a,b),scope)
  for(const name of ['ask','sermon-assist']) {const a=index.indexOf(`app.post('/v1/${name}'`),b=index.indexOf('\n}))',a)+4;vm.runInContext(index.slice(a,b),scope)}
  require('../server/src/routes/generation').mount(scope.app,db,scope)
  return {db,modelCalls:()=>modelCalls, async invoke(url,body) {
    const res={statusCode:200,status(code){this.statusCode=code;return this},json(value){this.body=value;return this},setHeader(){}}
    await handlers.get(url)({body,identity:{account:{id:'account-a'},installId:'install'}},res)
    return res
  }}
}
for(const [method,url] of [['analyze','/v1/analyze'],['ask','/v1/ask'],['sermonAssist','/v1/sermon-assist']]) for(const [status,edge] of [[504,'<html>timeout</html>'],[502,'<html>gateway</html>'],[504,{message:'upstream timeout'}],[520,{code:'EDGE_FAILURE'}]]) test(`real ${url} + meter replay after ${status}/${typeof edge}: one claim`,async()=>{
  const h=routesFixture();let attempts=0
  const scope={module:{exports:{}},require:require('node:module').createRequire(path.resolve('electron/hosted/client.js')),process:{env:{OPERATOR_API_URL:'https://fixture.invalid'}},AbortController,TypeError,Date,setTimeout,clearTimeout,TextDecoder,
    fetch:async(url,options)=>{const res=await h.invoke(new URL(url).pathname,JSON.parse(options.body));assert.equal(res.statusCode,200,JSON.stringify(res.body));attempts++;const wireStatus=attempts===1?status:res.statusCode;const body=attempts===1?edge:res.body;return {ok:wireStatus===200,status:wireStatus,text:async()=>typeof body==='string'?body:JSON.stringify(body)}}}
  vm.runInNewContext(fs.readFileSync('electron/hosted/client.js','utf8'),scope)
  const data=new Map(),store={get:(k,d)=>data.get(k)??d,set:(k,v)=>data.set(k,v)}
  const payload={text:'For God so loved',reference:'John 3',studyId:'owned',question:'Meaning?',history:[],agent:'scholar'}
  await assert.rejects(scope.module.exports[method](store,payload))
  await scope.module.exports[method](store,payload)
  assert.equal(h.modelCalls(),1);assert.equal(h.db.studiesUsed(),method==='analyze'?1:0)
  assert.equal(method==='analyze'?h.db.studies.length:h.db.holds.length,1)
})
for(const agent of ['exegetical','theological','homiletical','scholar']) test(`standing ${agent} agent is refused by account cap before model work`,async()=>{
  const h=routesFixture();h.db.events.push({account:'account-a',usd:5,at:h.db.now()})
  const result=await h.invoke('/v1/sermon-assist',{agent,question:'Meaning?',history:[],requestId:'cap-agent-request-1234',aiConsentVersion:'operator-ai-processing-v1'})
  assert.equal(result.statusCode,429);assert.equal(result.body.error,'ACCOUNT_DAILY_SPEND_LIMIT');assert.equal(h.modelCalls(),0);assert.equal(h.db.holds.length,0)
})

for(const tool of Object.keys(TOOLS)) test(`real hosted handler ${tool} refuses at cap without a study debit`,async()=>{
  const db=database();db.events.push({account:'account-a',usd:5,at:db.now()});let calls=0
  const source=fs.readFileSync('server/src/test-hosted-tools.js','utf8')
  const a=source.indexOf('const payloads = '),b=source.indexOf('\nfunction harness',a)
  const scope={require:require('node:module').createRequire(path.resolve('server/src/test-hosted-tools.js'))}
  vm.runInNewContext(source.slice(a,b)+'\nglobalThis.inputs=payloads',scope)
  const handler=require('../server/src/routes/hosted-tools').buildHandler({db,tool,accounting:meter,AI_PROCESSING_CONSENT_VERSION:'operator-ai-processing-v1',run:async()=>{calls++;return {result:{}}},sendAskClaimRefusal:(res,claim)=>res.status(claim.status).json(claim.body)})
  const res={statusCode:200,status(code){this.statusCode=code;return this},json(body){this.body=body;return this}}
  await handler({identity:{account:{id:'account-a',plan:'starter',status:'active'},installId:'install'},body:{input:scope.inputs[tool],requestId:'cap-tool-request-1234',aiConsentVersion:'operator-ai-processing-v1'}},res)
  assert.equal(res.statusCode,429);assert.equal(res.body.error,'ACCOUNT_DAILY_SPEND_LIMIT');assert.equal(calls,0);assert.equal(db.studiesUsed(),0);assert.equal(db.holds.length,0)
})
test('fixture runner passes macOS state flag, reports timeout, and creates profile after build',()=>{
  let spawned,timeout,output=''
  const source=fs.readFileSync('scripts/run-electron-fixture.cjs','utf8')
  const module={exports:{}},fakeRequire=name=>name==='node:fs'?{rmSync(){}}:{fork(){},spawn:(exe,args)=>{spawned=args;return {pid:12,once(){}}}}
  fakeRequire.main=module
  vm.runInNewContext(source,{module,require:fakeRequire,process:{argv:['node','script','dir','fixture','executable'],platform:'darwin',once(){},kill(){},exit(){}},setTimeout:fn=>{timeout=fn;return 1},clearTimeout(){},console:{error:(...args)=>output+=args.join(' ')}})
  assert.deepEqual([...spawned],['fixture','dir','-ApplePersistenceIgnoreState','YES'])
  timeout();assert.match(output,/timed out.*fixture/)
  const chromium=fs.readFileSync('scripts/test-round5-chromium.cjs','utf8')
  assert.ok(chromium.indexOf("fs.mkdirSync(path.join(dir, 'profile')")>chromium.indexOf("await (await import('vite')).build"))
  assert.ok(chromium.indexOf("fs.mkdirSync(path.join(dir, 'profile')")<chromium.indexOf('process.exitCode = await'))
})
