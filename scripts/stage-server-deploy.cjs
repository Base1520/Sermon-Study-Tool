const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const root = path.resolve(__dirname, '..')
const library = 'resources/theology-retrieval/library.sqlite3'
const fixed = ['.dockerignore', 'server/Dockerfile', 'server/package.json', 'server/package-lock.json', 'electron/commentary-contract.js']
function git(args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }) }
function allowedFiles() {
  return [...new Set([...git(['ls-files', '-z']).split('\0').filter(name =>
    fixed.includes(name) || (/^(server\/(src|migrations|certs)|electron\/(plainread|groupguide)|resources\/theology-retrieval)\//.test(name)
      && !/(^|\/)(test[-.]|\.env|.*credential|.*secret|.*embedded-key)/i.test(name)
      && /\.(?:js|cjs|mjs|json|sql|py|md|txt|cer)$/.test(name))), library])].sort()
}
function stage(destination) {
  const target = path.resolve(destination)
  // Resolve the parent to prevent a symlink outside the repo pointing back in.
  const parent = fs.realpathSync(path.dirname(target))
  if (parent === root || parent.startsWith(root + path.sep) || target === root) throw new Error('Stage must be outside this worktree')
  if (git(['status', '--porcelain', '--untracked-files=all']).trim()) throw new Error('Refusing export: worktree is dirty')
  if (fs.existsSync(target)) throw new Error('Stage destination already exists')
  const names = allowedFiles()
  for (const name of names) if (!fs.lstatSync(path.join(root, name)).isFile()) throw new Error(`Required regular file missing: ${name}`)
  if (!fs.statSync(path.join(root, library)).size) throw new Error('Required SQLite is empty')
  fs.mkdirSync(target)
  try {
    for (const name of names) {
      fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true })
      fs.copyFileSync(path.join(root, name), path.join(target, name))
    }
    require('./check-docker-graph.cjs').checkDockerGraph(target)
    console.log(`${names.length} files, ${names.reduce((n, f) => n + fs.statSync(path.join(target, f)).size, 0)} bytes`)
    return target
  } catch (error) { fs.rmSync(target, { recursive: true, force: true }); throw error }
}
module.exports = { allowedFiles, stage }
if (require.main === module) {
  if (process.argv.length !== 3) throw new Error('Usage: bash scripts/stage-server-deploy.sh /absolute/outside/export')
  console.log(`Verified server export: ${stage(process.argv[2])}`)
}
