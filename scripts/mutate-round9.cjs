const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process')
const suite='scripts/test-round9.cjs',ui='scripts/test-round5-ui.cjs'
const cases=[
 ['1 dirty export allowed','scripts/stage-server-deploy.cjs',"if (git(['status', '--porcelain', '--untracked-files=all']).trim())",'if (false)'],
 ['1 in-repo export allowed','scripts/stage-server-deploy.cjs','if (parent === root || parent.startsWith(root + path.sep) || target === root)','if (false)'],
 ['1 library omitted','scripts/stage-server-deploy.cjs',', library])','])'],
 ['1 deploy service omitted','server/DEPLOY-STAGING.md','railway up --no-gitignore --service api','railway up --no-gitignore'],
 ['2 array primitive accepted','electron/plainread/hosted-tool-input.js',"if (objectRows && (!row || typeof row !== 'object' || Array.isArray(row))) fail()",'void objectRows'],
 ['2 array cap removed','electron/plainread/hosted-tool-input.js','if (value.length > 60) fail()','void value'],
 ['2 reference cap removed','electron/plainread/hosted-tool-input.js',"if (key === 'reference' && value.length > 200) fail()",'void key'],
 ['2 prompt pretty printed','electron/plainread/pipeline.js','JSON.stringify(payload)','JSON.stringify(payload, null, 2)'],
 ['2 assembled input budget removed','server/src/model-budget.js','bytes + size > plan.bytes','false'],
 ['2 pass ceiling removed','server/src/model-budget.js','calls + 1 > plan.calls','false'],
 ['4 impossible reserve no longer distinct','server/src/meter.js','if (reserveUsd > cap)','if (false)'],
 ['4 plural regression','server/src/meter.js',"${hours === 1 ? 'hour' : 'hours'}",'hours'],
 ['5 paid read cap restored','server/src/meter.js',"if (!rows.length) return false", "if (!rows.length) return false\n    await accountDailySpendLimit(client, rows[0].account_id, 1.3)"],
 ['6 uncertain predicate removed','server/src/meter.js',"state = 'held' AND accounting_uncertain = false", "state = 'held'",null,true],
 ['7 reset waits 24h for live hold','server/src/meter.js',"LEAST(created_at + interval '24 hours', now() + interval '1 minute')", "created_at + interval '24 hours'",null,true],
 ['8 terminal code omitted','electron/hosted/client.js',"'SERMON_ASSIST_FAILED', ",''],
 ['8 portable fixture regressed','server/src/test-hosted-tools.js',"require('node:path').join(__dirname, '../../electron/hosted/client.js')", "'electron/hosted/client.js'"],
 ['8 SIGTERM cleanup removed','scripts/test-environment.cjs',"process.once('SIGTERM', () => { cleanup(); process.exit(143) })","process.once('SIGTERM', () => { process.exit(143) })"],
 ['8 nodrag control','src/components/WorshipStructure.tsx','className="nowheel nodrag"','className="nowheel"',ui],
 ['8 portal control','src/components/HistoryPanel.tsx','{createPortal(<AnimatePresence>','{(<AnimatePresence>',ui,false,['</AnimatePresence>, document.body)}','</AnimatePresence>)}']],
 ['8 Series error control','src/components/SeriesPanel.tsx','setSynthesisError(friendlyApiErrorText(e))','void e',ui],
 ['8 Series retry control','src/components/SeriesPanel.tsx','onClick={synthesize} disabled={synthesizing}>Retry','onClick={() => {}} disabled={synthesizing}>Retry',ui],
 ['9 arbitrary help URL allowed','electron/help-video-url.cjs',"['youtube.com', 'www.youtube.com', 'youtu.be'].includes(url.hostname)",'true'],
 ['9 feature link removed','src/components/HelpVideo.tsx','if (!tour && !id) return null','if (!tour) return null'],
 ['9 header link removed','src/components/BookCompass.tsx','<HelpVideo feature="book-compass" />',''],
]
const registry='electron/plainread/hosted-tools-registry.js'
for(const [name] of Object.entries(require('../'+registry).TOOLS)) {
 const line=fs.readFileSync(registry,'utf8').split('\n').find(s=>s.includes(`'${name}':`))
 cases.push(['3 under-reserve '+name,registry,line,line.replace(/reserveUsd: [\d.]+/,'reserveUsd: 0.001')])
}
for(const name of ['STUDY','ANALYZE','ASK','GUIDED_STUDY','QUICK_STUDY']) {
 const line=fs.readFileSync('server/src/meter.js','utf8').split('\n').find(s=>s.startsWith(`const ${name}_RESERVE_USD =`))
 cases.push(['3 under-reserve '+name,'server/src/meter.js',line,`const ${name}_RESERVE_USD = 0.001`])
}
cases.push(['3 under-reserve sermon general','server/src/index.js','reserveUsd: generalMode ? 0.10 : 0.20','reserveUsd: generalMode ? 0.001 : 0.20'])
cases.push(['3 under-reserve sermon grounded','server/src/index.js','reserveUsd: generalMode ? 0.10 : 0.20','reserveUsd: generalMode ? 0.10 : 0.001'])
cases.push(['2 budget refusal becomes uncertain spend','server/src/hosted-tools.js',"if (error?.code === 'INPUT_TOO_LARGE') { modelCalls--; throw error }",''])
const run=suite=>spawnSync(process.execPath,[suite],{encoding:'utf8',timeout:20000,maxBuffer:4*1024*1024})
for(const name of new Set([suite,ui])) { const r=run(name);assert.equal(r.status,0,r.stdout+r.stderr);console.log('BASELINE PASS '+name) }
const report=[]
for(const [name,file,from,to,target,all,extra] of cases) {
 const original=fs.readFileSync(file,'utf8');let mutant=all?original.replaceAll(from,to):original.replace(from,to)
 if(extra)mutant=mutant.replace(...extra)
 assert.notEqual(mutant,original,name)
 try {
  fs.writeFileSync(file,mutant);const r=run(target||suite)
  const state=r.status===0?'SURVIVED':r.signal||r.error?'BLOCKED_RUNTIME':'KILLED'
  report.push({name,file,suite:target||suite,state,exit:r.status,sha256:crypto.createHash('sha256').update(original).digest('hex')})
  console.log(`${state}: ${name}\n`+(r.stdout+r.stderr).split('\n').filter(s=>/✖|AssertionError/.test(s)).slice(0,5).join('\n'))
 } finally {fs.writeFileSync(file,original);assert.equal(fs.readFileSync(file,'utf8'),original)}
}
fs.writeFileSync('CODEX-round9-mutations.json',JSON.stringify(report,null,2)+'\n')
console.log(JSON.stringify(report.reduce((a,r)=>(a[r.state]=(a[r.state]||0)+1,a),{})))
if(report.some(r=>r.state!=='KILLED'))process.exitCode=1
