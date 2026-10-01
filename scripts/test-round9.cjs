const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const root = path.resolve(__dirname, '..')
const source = file => fs.readFileSync(path.join(root, file), 'utf8')
const { validateInput, TOOLS } = require('../server/src/hosted-tools')
const { validateAnalysis, projectToolInput } = require('../electron/plainread/hosted-tool-input')
const { PLANS, worstCase, budgetClient } = require('../server/src/model-budget')
const meter = require('../server/src/meter')

test('analysis shape is bounded before projection, prompts, and HTTP model work', () => {
  for (const analysis of ['x'.repeat(120000), [], {reference:'x'.repeat(201)}, {phrases:Array(61).fill({})}, {phrases:['x'.repeat(59000)]}, {phrases:[null]}, {outline:[[]]}, {reference:'John 3',passageText:'x'.repeat(60000)}]) assert.throws(() => validateAnalysis(analysis), /object|Invalid|large/)
  for (const tool of ['draft-sermon','group-guide-generate','group-guide-save','mission-brief']) {
    assert.throws(() => validateInput(tool, {analysis:{reference:'John 3',passageText:'text',phrases:['a'.repeat(50000)]}}))
    assert.throws(() => projectToolInput(tool,{analysis:{reference:'x'.repeat(201)}}))
  }
  assert.throws(() => validateInput('series-synthesize',{series:{name:'name',passages:['bad']}}))
  assert.throws(() => projectToolInput('draft-sermon',{analysis:{reference:'John 3'},profile:{sermons:[null]}}))
  validateAnalysis({reference:'John 3',phrases:Array(60).fill({text:'text'})})
  const index = source('server/src/index.js'), start=index.indexOf("app.post('/v1/read'")
  assert.ok(index.indexOf('validateAnalysis(analysis)',start)<index.indexOf('await claimStudy(req,',start))
  assert.match(source('electron/plainread/pipeline.js'), /function buildPayload\(analysis\) \{\s*require\('\.\/hosted-tool-input'\)\.validateAnalysis\(analysis\)/)
  for (const file of ['electron/plainread/pipeline.js','electron/groupguide/index.js']) assert.doesNotMatch(source(file), /JSON.stringify\([^\n]*, null, 2\)/)
})

test('each actual reserve covers computed bounded input, output and pass costs', () => {
  const reserves = { ...Object.fromEntries(Object.entries(TOOLS).map(([k,v])=>[k,v.reserveUsd])), read:meter.STUDY_RESERVE_USD, analyze:meter.ANALYZE_RESERVE_USD, ask:meter.ASK_RESERVE_USD, 'quick-study':meter.QUICK_STUDY_RESERVE_USD, 'guided-study':meter.GUIDED_STUDY_RESERVE_USD, 'sermon-assist-grounded':.20,'sermon-assist-general':.10 }
  for(const [name,plan] of Object.entries(PLANS)) {
    assert.ok(reserves[name]>=worstCase(plan),`${name}: ${reserves[name]} < ${worstCase(plan)}`)
    assert.equal(reserves[name],plan.reserve)
  }
  assert.equal(PLANS.read.outputUsd, (2*6000+2*3000)*25/1e6)
  assert.equal(PLANS.analyze.outputUsd, 2*(8000*25+3000*15)/1e6)
  assert.equal(PLANS['guided-study'].outputUsd,2*(1200+1150+850)*5/1e6)
  assert.match(source('server/src/index.js'), /reserveUsd: generalMode \? 0.10 : 0.20/)
  assert.match(source('server/src/routes/generation.js'), /reserveUsd: meter.ANALYZE_RESERVE_USD/)
  assert.equal(Object.values(TOOLS).reduce((n,t)=>n+t.studyCost,0),3)
})
for(const [route,plan] of Object.entries(PLANS)) test(`${route}: adversarial assembled input and repeated passes cannot exceed reserve`, () => {
  let calls=0
  const client=budgetClient({messages:{create:()=>{calls++}}},route)
  assert.throws(()=>client.messages.create({model:plan.model||'claude-opus-4-8',max_tokens:1,messages:[{role:'user',content:'x'.repeat(plan.bytes)}]}), /safe model budget/)
  assert.equal(calls,0)
  for(let n=0;n<plan.calls;n++) client.messages.create({model:plan.model||'claude-opus-4-8',max_tokens:1,messages:[]})
  assert.throws(()=>client.messages.create({model:plan.model||'claude-opus-4-8',max_tokens:1}), /safe model budget/)
  assert.equal(calls,plan.calls)
  const second=budgetClient({messages:{create:()=>{throw Error('provider reached')}}},route)
  assert.throws(()=>second.messages.create({model:'claude-opus-4-8',max_tokens:1000000}),/safe model budget/)
})
test('all engine client factories share one budget across verifier clients',()=>{
  const engine=source('server/src/engine.js')
  assert.equal((engine.match(/createClient: budgetClientFactory\(/g)||[]).length,6)
  assert.match(source('server/src/model-budget.js'), /return apiKey => client \|\|=/)
  assert.doesNotMatch(source('server/src/hosted-tool-prompts.js'), /tools: \[webSearchTool\]/)
})

test('reserve above cap has no reset promise; live holds recheck shortly; singular hour',async()=>{
  let queries=0
  const db={query:async()=>{queries++;return {rows:[{usd:5,expires_at:new Date(Date.now()+60000)}]}}}
  const impossible=await meter.accountDailySpendLimit(db,'a',5.01)
  assert.equal(impossible.body.error,'ACCOUNT_RESERVE_EXCEEDS_CAP');assert.equal(impossible.body.resetAt,undefined);assert.equal(queries,0)
  assert.match(impossible.body.message,/Waiting will not reset/)
  const held=await meter.accountDailySpendLimit(db,'a',.2)
  assert.ok(Date.parse(held.body.resetAt)-Date.now()<65000)
  assert.match(held.body.message,/about 1 minute/)
})
test('uncertain/swept actuals count once for 24h; full ceilings only for certain live holds',async()=>{
  let sql
  const db={query:async q=>{sql=q;return {rows:[{usd:.12,expires_at:new Date(Date.now()+86400000)}]}}}
  assert.equal(await meter.accountDailySpendLimit(db,'a',4.88),null)
  assert.equal((await meter.accountDailySpendLimit(db,'a',4.89)).ok,false)
  assert.equal((sql.match(/state = 'held' AND accounting_uncertain = false/g)||[]).length,2)
  assert.match(sql,/at > now\(\) - interval '24 hours'/)
  assert.equal((sql.match(/now\(\) \+ interval '1 minute'/g)||[]).length,2)
  assert.doesNotMatch(source('server/src/meter.js'), /SUM\(reserved_usd\).*AS uncertain/)
})
test('paid read skips cap, restores the read ceiling and keeps the global lock',async()=>{
  let updates=0,locked=false
  const db={connect:async()=>({release(){},query:async(sql,args)=>{
    if(/pg_advisory/.test(sql)) locked=true
    if(/account_daily_spend/.test(sql)) throw Error('paid read cap checked')
    if(/SELECT account_id/.test(sql)) return {rows:[{account_id:'a',reserved_usd:.4}]}
    if(/UPDATE study_reservation/.test(sql)){assert.equal(args[1],1.3);updates++;return {rowCount:1}}
    return {rows:[]}
  }})}
  assert.equal(await meter.holdStudyReservationForReading(db,'study'),true)
  assert.equal(updates,1);assert.equal(locked,true)
})

test('staging uses tracked allow-list, refuses dirty and in-repo exports, docs link outside',()=>{
  const filename=path.join(__dirname,'stage-server-deploy.cjs')
  const actualRequire=createRequire(filename);let dirty=true,copies=0
  const scope={__dirname,module:{exports:{}},console,require:name=>name==='node:child_process'?{execFileSync:(_cmd,args)=>args[0]==='status'?(dirty?' M server/src/index.js':''):'.dockerignore\0server/src/index.js\0store/private.json\0server/src/untracked-secret.js\0'}:name==='node:fs'?{realpathSync:p=>p,existsSync:()=>false,lstatSync:()=>({isFile:()=>true}),statSync:()=>({size:100}),mkdirSync(){},copyFileSync(){copies++},rmSync(){}}:name==='./check-docker-graph.cjs'?{checkDockerGraph(){}}:actualRequire(name)}
  vm.runInNewContext(source('scripts/stage-server-deploy.cjs'),scope)
  const stage=scope.module.exports
  assert.deepEqual([...stage.allowedFiles()],['.dockerignore','resources/theology-retrieval/library.sqlite3','server/src/index.js'])
  assert.throws(()=>stage.stage(path.join(root,'export')),/outside/)
  assert.throws(()=>stage.stage('/outside/export'),/dirty/);assert.equal(copies,0)
  dirty=false;stage.stage('/outside/export');assert.equal(copies,3)
  const doc=source('server/DEPLOY-STAGING.md')
  assert.match(doc,/railway link --project operator-api --environment production --service api/)
  assert.match(doc,/railway up --no-gitignore --service api/)
  assert.match(doc,/76 files.*9 MB/)
})

test('terminal sermon failure clears client retention; portable fixture and adapter cleanup',()=>{
  assert.match(source('electron/hosted/client.js'), /'SERMON_ASSIST_FAILED'/)
  assert.match(source('server/src/test-hosted-tools.js'), /path'\).join\(__dirname, '\.\.\/\.\.\/electron\/hosted\/client.js'/)
  assert.equal(fs.existsSync(path.join(root,'CODEX-round6-test-environment.cjs')),false)
  assert.match(source('scripts/test-environment.cjs'), /process.once\('SIGTERM', \(\) => \{ cleanup\(\); process.exit\(143\) \}\)/)
})

test('every mapped video renders a link, missing features render none, URL allow-list rejects arbitrary hosts',()=>{
  const videos=require('../electron/help-videos.json')
  const {allowedHelpVideoUrl}=require('../electron/help-video-url.cjs')
  for(const url of ['https://youtube.com/watch?v=x','https://www.youtube.com/playlist?list=x','https://youtu.be/x']) assert.equal(allowedHelpVideoUrl(url),true)
  for(const url of ['https://example.com','https://youtube.com.evil.test','http://youtube.com','https://user@youtube.com','javascript:alert(1)']) assert.equal(allowedHelpVideoUrl(url),false,url)
  const ts=require('typescript'),jsx=(type,props)=>({type,props}),scope={exports:{},require:name=>name==='react'?{useState:()=>[false,()=>{}]}:name==='react/jsx-runtime'?{jsx,jsxs:jsx}:name.endsWith('.json')?videos:name.endsWith('.cjs')?{allowedHelpVideoUrl}:{} }
  vm.runInNewContext(ts.transpileModule(source('src/components/HelpVideo.tsx'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,scope)
  const components=fs.readdirSync(path.join(root,'src/components')).filter(f=>f.endsWith('.tsx')).map(f=>source('src/components/'+f)).join('\n')
  for(const [feature,id] of Object.entries(videos.features)) {
    const tree=scope.exports.HelpVideo({feature}),link=tree.props.children[0]
    assert.equal(link.type,'a');assert.equal(link.props.href,`https://www.youtube.com/watch?v=${id}`)
    assert.match(components,new RegExp(`<HelpVideo feature="${feature}"`))
  }
  for(const feature of ['unmapped-feature']) assert.equal(scope.exports.HelpVideo({feature}),null)
  const tour=scope.exports.HelpVideo({tour:true}).props.children[0]
  assert.equal(tour.props.href,`https://www.youtube.com/playlist?list=${videos.playlist}`)
  assert.match(source('electron/main.js'),/label: 'Feature Tour'/)
  assert.match(source('electron/main.js'),/allowedHelpVideoUrl\(url\)/)
  assert.match(source('src/mobile/MobileApp.tsx'),/<HelpVideo tour \/>/)
  assert.match(source('src/components/HelpVideo.tsx'),/Browser.open\(\{ url \}\)/)
})

test('SIGTERM removes only the adapter-owned temporary directory', () => {
  const {spawnSync}=require('node:child_process')
  const child=spawnSync(process.execPath,['-e',"const env=require('./scripts/test-environment.cjs')(); console.log(env.TMPDIR); process.kill(process.pid,'SIGTERM'); setTimeout(()=>{},1000)"],{cwd:root,encoding:'utf8'})
  assert.equal(child.status,143,child.stderr)
  assert.equal(fs.existsSync(child.stdout.trim()),false)
})
test('SERMON_ASSIST_FAILED is terminal while an edge 500 is ambiguous', () => {
  const text=source('electron/hosted/client.js'),start=text.indexOf('function retainPendingRequest('),end=text.indexOf('\n/**',start)
  class HostedRefusal extends Error { constructor(code){super(code);this.code=code;this.status=500} }
  const scope={HostedRefusal,TypeError};vm.runInNewContext(text.slice(start,end),scope)
  assert.equal(scope.retainPendingRequest(new HostedRefusal('SERMON_ASSIST_FAILED')),false)
  assert.equal(scope.retainPendingRequest(new HostedRefusal('EDGE_FAILURE')),true)
})
test('read HTTP rejects adversarial analysis before account, reservation or model dependencies',async()=>{
  const index=source('server/src/index.js'),start=index.indexOf("app.post('/v1/read'"),end=index.indexOf('\n}))',start)+4
  let handler
  const scope={app:{post:(_url,fn)=>handler=fn},route:fn=>fn,require:createRequire(path.join(root,'server/src/index.js'))}
  vm.runInNewContext(index.slice(start,end),scope)
  for(const analysis of ['x'.repeat(120000),{reference:'x'.repeat(201)},{reference:'John 3',phrases:['x'.repeat(50000)]},{reference:'John 3',phrases:Array(61).fill({text:'x'})}]) {
    const res={status(n){this.code=n;return this},json(body){this.body=body;return this}}
    await handler({body:{reference:'John 3',analysis}},res)
    assert.equal(res.code,413);assert.equal(res.body.error,'INPUT_TOO_LARGE')
  }
})
test('oversized hosted prompt is rejected without provider calls or false accounting uncertainty',async()=>{
  let calls=0
  await assert.rejects(require('../server/src/hosted-tools').runTool({}, {tool:'word-study',input:{},requestId:'oversized'}, {
    createClient:()=>({messages:{create:async()=>{calls++;throw Error('provider reached')}}}),
    operation:async(_input,client)=>client.messages.create({model:'claude-opus-4-8',max_tokens:1800,messages:[{role:'user',content:'x'.repeat(60000)}]}),
  }),error=>error.code==='INPUT_TOO_LARGE')
  assert.equal(calls,0)
})
