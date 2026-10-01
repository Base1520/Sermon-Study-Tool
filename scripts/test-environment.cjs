// Test-process-only environment adapter; no persistent configuration changes.
const fs = require('node:fs')
const path = require('node:path')
module.exports = function testEnvironment() {
  const parent = path.join(__dirname, '..', '.round6-test-tmp')
  fs.mkdirSync(parent, { recursive: true })
  const temporary = fs.mkdtempSync(path.join(parent, 'run-'))
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    try {
      fs.rmSync(temporary, { recursive: true, force: true })
      cleaned = true
    } catch { return /* Exit gets one final retry if beforeExit raced a child. */ }
    try { fs.rmdirSync(parent) } catch { /* Other test runners may still own children. */ }
  }
  process.once('beforeExit', cleanup)
  process.once('exit', cleanup)
  process.once('SIGTERM', () => { cleanup(); process.exit(143) })
  process.once('SIGINT', () => { cleanup(); process.exit(130) })
  const bin = path.join(temporary, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mktemp'), `#!/bin/sh
if [ "$#" -eq 1 ] && [ "$1" = "-d" ]; then
  exec /usr/bin/mktemp -d "$TMPDIR/operator-release.XXXXXX"
fi
exec /usr/bin/mktemp "$@"
`, { mode: 0o755 })
  const gitDirectory = '/Library/Developer/CommandLineTools/usr/bin'
  return { ...process.env, TMPDIR: temporary, PATH: bin + ':' + (fs.existsSync(path.join(gitDirectory, 'git')) ? gitDirectory + ':' : '') + process.env.PATH }
}
