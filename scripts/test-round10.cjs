const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { budgetClient, PLANS, worstCase } = require('../server/src/model-budget')
const { analyzePassage } = require('../electron/plainread/analyze')
const { operations } = require('../server/src/hosted-tool-prompts')
const response = text => ({ content: [{ type: 'text', text }], usage: { input_tokens: 1, output_tokens: 1 } })

test('full 12000-character Analyze, both branches and escaped Unicode, with one provider retry', async () => {
  for (const unit of ['x', '漢', '\u0000']) for (const long of [false, true]) {
    let calls = 0, retryUsed = false
    const sizes = []
    const provider = budgetClient({ messages: { create: async params => {
      calls++; sizes.push({ model: params.model, bytes: Buffer.byteLength(JSON.stringify(params)) + 1024, output: params.max_tokens })
      if (!retryUsed) { retryUsed = true; throw Object.assign(Error('mock overload'), { status: 529 }) }
      return response(JSON.stringify({ mainTheme: 'theme', phrases: [], culturalNotes: [{ term: 'context' }], genre: { genre: 'Epistle' } }))
    } } }, 'analyze')
    const prefix = long ? '1 a\n2 b\n3 c\n4 d\n5 e\n6 f\n7 g\n' : ''
    const result = await analyzePassage({ text: prefix + unit.repeat(12000-prefix.length), reference: 'John 3', apiKey: 'mock', createClient: () => provider,
      retry: async fn => { try { return await fn() } catch(e) { if(e.status !== 529) throw e; return fn() } } })
    assert.equal(calls, long ? 4 : 3)
    assert.equal(result.culturalNotes.length, 1)
    assert.equal(result.genre.genre, 'Epistle')
    assert.deepEqual(result.warnings, [])
    assert.ok(sizes.every(p => p.bytes <= 85000))
  }
  assert.ok(PLANS.analyze.reserve >= worstCase(PLANS.analyze))
  assert.equal(PLANS['guided-study'].calls, 6)
  assert.equal(PLANS['guided-study'].bytes, 54000)
  assert.equal(PLANS['guided-study'].outputUsd, .032)
})
test('own-model dollar pricing permits cheap calls and rejects spend above reserve', () => {
  const plan = PLANS.ask, original = plan.reserve
  try {
    plan.reserve = .03
    let calls = 0
    const params = { model: 'claude-haiku-4-5', max_tokens: 1, messages: [{role:'user',content:'x'.repeat(18000)}] }
    budgetClient({messages:{create:()=>calls++}},'ask').messages.create(params)
    assert.equal(calls,1)
    assert.throws(()=>budgetClient({messages:{create:()=>calls++}},'ask').messages.create({...params,model:'claude-opus-4-8'}),e=>e.code==='INPUT_TOO_LARGE')
    assert.equal(calls,1)
  } finally { plan.reserve = original }
})
test('failed or invalid enrichment reports missing sections visibly', async () => {
  for(const invalid of [false,true]) {
    const result=await analyzePassage({text:'text',reference:'John 3',apiKey:'mock',createClient:()=>({messages:{create:async p=>{
      if(p.model.includes('sonnet')) { if(invalid)return response('invalid');throw Error('mock unavailable') }
      return response('{"mainTheme":"theme"}')
    }}}),retry:fn=>fn()})
    assert.match(result.warnings[0], /Cultural notes and genre/)
  }
  assert.match(fs.readFileSync('src/components/Desk.tsx','utf8'),/warnings\?\.map\(warning => <div role="alert"/)
})
test('Draft preflights all three passes before any paid dispatch; default OFF and ON are mocked', async () => {
  const prior=process.env.HOSTED_DRAFT_WEB_SEARCH
  try {
    for(const setting of [undefined,'true']) {
      if(setting)process.env.HOSTED_DRAFT_WEB_SEARCH=setting;else delete process.env.HOSTED_DRAFT_WEB_SEARCH
      const sent=[]
      const client=budgetClient({messages:{create:async p=>{sent.push(p);return response(sent.length===3?'{}':'memo')}}},'draft-sermon')
      await operations['draft-sermon']({analysis:{reference:'John 3'}},client)
      assert.equal(sent.length,3)
      for(const p of sent) {
        if(setting)assert.deepEqual(p.tools,[{type:'web_search_20250305',name:'web_search',max_uses:2}])
        else {assert.equal(p.tools,undefined);assert.doesNotMatch(JSON.stringify(p),/You may search|BDAG|Mounce|search for/i);assert.match(JSON.stringify(p),/Do not invent source attributions or cite reference works from memory/)}
      }
      let calls=0
      await assert.rejects(operations['draft-sermon']({analysis:{reference:'John 3',phrases:[{text:'x'.repeat(45000)}]}},{messages:{create:async()=>{calls++;return response('{}')}}}),e=>e.code==='INPUT_TOO_LARGE')
      assert.equal(calls,0)
    }
  } finally {if(prior===undefined)delete process.env.HOSTED_DRAFT_WEB_SEARCH;else process.env.HOSTED_DRAFT_WEB_SEARCH=prior}
})
test('budget HTTP refusal is 413, releases both holds and does not promise a retry will fix it', async () => {
  let releases=0,finished=0
  const handler=require('../server/src/routes/hosted-tools').buildHandler({tool:'draft-sermon',db:{},AI_PROCESSING_CONSENT_VERSION:'v',
    accounting:{RESERVATION_HEARTBEAT_MS:60000,reserveAsk:async()=>({ok:true}),releaseStudyReservation:async()=>releases++,releaseAskReservation:async(_db,_id,options)=>{assert.equal(options.accountingUncertain,false);releases++}},
    admission:{finish:async()=>finished++},run:async()=>{throw Object.assign(Error('budget'),{code:'INPUT_TOO_LARGE'})}})
  const res={status(n){this.code=n;return this},json(body){this.body=body;return this}}
  await handler({identity:{account:{id:'acct',plan:'starter',status:'active'}},body:{input:{analysis:{reference:'John 3'}},requestId:'round10-request-0001',aiConsentVersion:'v'}},res)
  assert.equal(res.code,413);assert.equal(res.body.error,'INPUT_TOO_LARGE');assert.match(res.body.message,/Shorten/);assert.equal(releases,2);assert.equal(finished,1)
})
test('mobile uses feature links and shared opener allow-list',()=>{
 const source=fs.readFileSync('src/mobile/MobileApp.tsx','utf8')
 for(const feature of ['ask','plain-reading'])assert.ok(source.includes(`<HelpVideo feature="${feature}" />`))
 for(const feature of ['culture','covenant'])assert.ok(fs.readFileSync('src/mobile/GuidedStudyDocument.tsx','utf8').includes(`<HelpVideo feature="${feature}" />`))
 assert.match(fs.readFileSync('src/mobile/TabletAgentPanel.tsx','utf8'), /<HelpVideo feature=\{agent === 'scholar' \? 'scholar' : 'study-agents'\}/)
 assert.match(fs.readFileSync('src/components/HelpVideo.tsx','utf8'),/if \(!allowedHelpVideoUrl\(url\)\) throw/)
})
