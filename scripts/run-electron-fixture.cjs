// A separate supervisor owns Electron and the disposable profile. IPC closes
// even on parent SIGKILL, so cleanup does not depend on parent finally blocks.
const fs = require('node:fs')
const { fork, spawn } = require('node:child_process')
function runFixture(dir, script, executable = require('electron')) {
  return new Promise((resolve, reject) => {
    const supervisor = fork(__filename, [dir, script, executable], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
    const stop = () => { if (supervisor.connected) supervisor.disconnect() }
    process.once('SIGTERM', stop); process.once('SIGINT', stop)
    const cleanup = () => { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop) }
    supervisor.once('error', error => { cleanup(); reject(error) })
    supervisor.once('exit', code => { cleanup(); resolve(code ?? 1) })
  })
}
module.exports = { runFixture }
if (require.main === module) {
  const [dir, script, executable] = process.argv.slice(2)
  const child = spawn(executable, [script, dir, '-ApplePersistenceIgnoreState', 'YES'], { detached: process.platform !== 'win32', stdio: 'inherit' })
  let finished = false
  const finish = (code = 1) => {
    if (finished) return
    finished = true
    clearTimeout(timer)
    try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL') } catch {}
    fs.rmSync(dir, { recursive: true, force: true })
    process.exit(code)
  }
  const timer = setTimeout(() => { console.error('Electron fixture timed out after 30 seconds:', script); finish(1) }, 30000)
  process.once('disconnect', () => finish(1))
  process.once('SIGTERM', () => finish(1)); process.once('SIGINT', () => finish(1))
  child.once('error', error => { console.error(error); finish(1) })
  child.once('exit', (code, signal) => {
    if (signal) console.error('Chromium did not complete:', signal)
    finish(code ?? 1)
  })
}
