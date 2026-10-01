const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const pause = () => new Promise(resolve => setTimeout(resolve, 25))
async function until(predicate) {
  for(let i=0;i<200;i++) { if(predicate()) return; await pause() }
  assert.fail('cleanup condition timed out')
}
for(const signal of ['SIGTERM','SIGKILL']) test(`parent ${signal} removes profile and stops isolated child`, async () => {
  const root=fs.mkdtempSync(path.join(process.cwd(),'.pointer-browser-cleanup-'))
  const profile=path.join(root,'profile');fs.mkdirSync(profile)
  const pidFile=path.join(root,'pid')
  const childFile=path.join(root,'child.cjs')
  fs.writeFileSync(childFile,`require('node:fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`)
  const launcher=path.resolve('scripts/run-electron-fixture.cjs')
  const parent=spawn(process.execPath,['-e',`require(${JSON.stringify(launcher)}).runFixture(${JSON.stringify(profile)},${JSON.stringify(childFile)},process.execPath)`],{stdio:'ignore'})
  let childPid
  try {
    await until(()=>fs.existsSync(pidFile));childPid=Number(fs.readFileSync(pidFile,'utf8'))
    parent.kill(signal)
    await until(()=>!fs.existsSync(profile))
    await until(()=>{try{process.kill(childPid,0);return false}catch{return true}})
  } finally { parent.kill('SIGKILL');if(childPid)try{process.kill(childPid,'SIGKILL')}catch{};fs.rmSync(root,{recursive:true,force:true}) }
})
test('both isolated profile prefixes are ignored', () => {
 const ignore=fs.readFileSync('.gitignore','utf8').split('\n')
 for(const prefix of ['.pointer-browser-*/','.round5-browser-*/']) assert.ok(ignore.includes(prefix))
})
