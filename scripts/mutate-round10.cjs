const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto'),{spawnSync}=require('node:child_process')
const cases=[
 ['Analyze old reserve','server/src/model-budget.js','reserve: 2.62','reserve: .40'],
 ['Analyze old bytes','server/src/model-budget.js','bytes: 340000','bytes: 24000'],
 ['Analyze lost retry','server/src/model-budget.js','analyze: { calls: 4','analyze: { calls: 3'],
 ['wrong own-model pricing','server/src/model-budget.js','size * rate.in','size * ratesFor().in'],
 ['dollar guard removed','server/src/model-budget.js','spentUsd + cost > plan.reserve + 1e-9','false'],
 ['Guided lost calls','server/src/model-budget.js',"'guided-study': { calls: 6","'guided-study': { calls: 3"],
 ['Guided wrong bytes','server/src/model-budget.js','bytes: 54000','bytes: 60000'],
 ['Guided lost output','server/src/model-budget.js','outputUsd: .032','outputUsd: .016'],
 ['Draft preflight removed','server/src/hosted-tool-prompts.js','if (!preflight) {','if (false) {'],
 ['search enabled by default','server/src/hosted-tool-prompts.js',"process.env.HOSTED_DRAFT_WEB_SEARCH === 'true'","process.env.HOSTED_DRAFT_WEB_SEARCH !== 'false'"],
 ['search three uses','server/src/hosted-tool-prompts.js','max_uses: 2','max_uses: 3'],
 ['OFF invites lexicons','server/src/hosted-tool-prompts.js','Use only the supplied passage.','You may search BDAG and Mounce.'],
 ['budget refusal 500','server/src/routes/hosted-tools.js',"error?.code === 'INPUT_TOO_LARGE' ? 413 : 500","error?.code === 'INPUT_TOO_LARGE' ? 500 : 500"],
 ['silent enrichment','electron/plainread/analyze.js',"warnings: enrich.warnings ?? []","warnings: []",null,true],
 ['mobile Ask omitted','src/mobile/MobileApp.tsx','<HelpVideo feature="ask" />',''],
 ['mobile reading omitted','src/mobile/MobileApp.tsx','<HelpVideo feature="plain-reading" />',''],
 ['mobile Covenant omitted','src/mobile/GuidedStudyDocument.tsx','<HelpVideo feature="covenant" />',''],
 ['mobile Study Agents omitted','src/mobile/TabletAgentPanel.tsx',"<HelpVideo feature={agent === 'scholar' ? 'scholar' : 'study-agents'} />",''],
 ['wrong rendered video ID','src/components/HelpVideo.tsx','watch?v=${id}','watch?v=wrong-video','scripts/test-round9.cjs'],
 ['wrong rendered playlist','src/components/HelpVideo.tsx','playlist?list=${videos.playlist}','playlist?list=wrong-playlist','scripts/test-round9.cjs'],
 ['arbitrary video URL','electron/help-video-url.cjs',"['youtube.com', 'www.youtube.com', 'youtu.be'].includes(url.hostname)",'true','scripts/test-round9.cjs'],
 ['live hold promises hour','server/src/meter.js','Recheck in about 1 minute','It resets in about 1 hour','scripts/test-round9.cjs'],
 ['portable server path regressed','server/src/test-hosted-tools.js',"path.join(__dirname, '../../electron/hosted/client.js')","path.resolve('electron/hosted/client.js')",'server/src/test-hosted-tools.js'],
]
const run=(suite,cwd)=>spawnSync(process.execPath,[suite],{cwd,encoding:'utf8',timeout:20000,maxBuffer:4*1024*1024})
for(const suite of ['scripts/test-round10.cjs','scripts/test-round9.cjs']) {const r=run(suite);assert.equal(r.status,0,r.stdout+r.stderr);console.log('BASELINE PASS '+suite)}
const report=[]
for(const [name,file,from,to,target,all] of cases){
 const original=fs.readFileSync(file,'utf8'),mutant=all?original.replaceAll(from,to):original.replace(from,to)
 assert.notEqual(mutant,original,name)
 try{
  fs.writeFileSync(file,mutant)
  const portable=name.startsWith('portable'),r=run(portable?'src/test-hosted-tools.js':target||'scripts/test-round10.cjs',portable?'server':undefined)
  const state=r.status===0?'SURVIVED':r.signal||r.error?'BLOCKED_RUNTIME':'KILLED'
  report.push({name,file,state,exit:r.status,sha256:crypto.createHash('sha256').update(original).digest('hex')})
  console.log(state+': '+name+'\n'+(r.stdout+r.stderr).split('\n').filter(s=>/✖|AssertionError/.test(s)).slice(0,5).join('\n'))
 }finally{fs.writeFileSync(file,original);assert.equal(fs.readFileSync(file,'utf8'),original)}
}
fs.writeFileSync('CODEX-round10-mutations.json',JSON.stringify(report,null,2)+'\n')
if(report.some(r=>r.state!=='KILLED'))process.exitCode=1
