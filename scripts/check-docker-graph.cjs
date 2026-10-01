const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { matchesGlob } = require('node:path')
const root = path.resolve(__dirname, '..')
const IGNORE_FILES = ['.dockerignore', '.railwayignore']
function excludedByRules(file, rules) {
  let ignored = false
  const ancestors = file.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
  for (const raw of rules) {
    const include = raw.startsWith('!')
    const pattern = (include ? raw.slice(1) : raw).replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
    if (ancestors.some(name => matchesGlob(name, pattern))) ignored = !include
  }
  return ignored
}
// Railway uses ignore::WalkBuilder.add_custom_ignore_filename (gitignore
// semantics), not Docker semantics. This evaluator deliberately accepts only
// the positive, unescaped patterns used by our root .railwayignore. Reject
// extensions rather than silently claiming an inclusion proof for new syntax.
// Source: https://github.com/railwayapp/cli/blob/master/src/controllers/upload.rs
function excludedByRailwayRules(file, rules) {
  const ancestors = file.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))
  return rules.some(raw => {
    assert.ok(/^[A-Za-z0-9_.*\/-]+$/.test(raw), `Unsupported Railway ignore syntax: ${raw}`)
    const anchored = raw.startsWith('/')
    const directoryOnly = raw.endsWith('/')
    const pattern = raw.replace(/^\.\//, '').replace(/^\/+|\/+$/g, '')
    const candidates = directoryOnly ? ancestors.slice(0, -1) : ancestors
    // Unlike shell globbing, gitignore wildcards include leading dots.
    const expression = pattern.split('/').map((part, index, parts) => {
      if (part === '**') return index < parts.length - 1 ? '(?:[^/]+/)*' : '.*'
      return part.replace(/\./g, '\\.').replace(/\*/g, '[^/]*') + (index < parts.length - 1 ? '/' : '')
    }).join('')
    const glob = new RegExp('^' + expression + '$')
    return candidates.some(name => glob.test(!anchored && !pattern.includes('/') ? path.posix.basename(name) : name))
  })
}
function checkDockerGraph(stagedRoot) {
  if (stagedRoot) {
    const allowed = require('./stage-server-deploy.cjs').allowedFiles()
    const actual = []
    function walk(dir, prefix = '') {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = prefix + entry.name
        assert.equal(entry.isSymbolicLink(), false, `staged symlink: ${name}`)
        if (entry.isDirectory()) walk(path.join(dir, entry.name), name + '/')
        else actual.push(name)
      }
    }
    walk(stagedRoot)
    assert.deepEqual(actual.sort(), allowed, 'staged export must match the explicit allow-list')
    for (const name of allowed) assert.ok(fs.readFileSync(path.join(stagedRoot, name)).equals(fs.readFileSync(path.join(root, name))), `staged bytes differ: ${name}`)
    assert.ok(fs.statSync(path.join(stagedRoot, 'resources/theology-retrieval/library.sqlite3')).size > 0)
  }
  const docker = fs.readFileSync(path.join(root, 'server/Dockerfile'), 'utf8')
  const ruleSets = IGNORE_FILES.map(file => fs.readFileSync(path.join(root, file), 'utf8').split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#')))
  const copies = docker.split('\n').filter(line => /^COPY /.test(line)).flatMap(line => {
    const args = line.split(/\s+/).slice(1)
    const destination = args.pop().replace(/^\.\//, '').replace(/\/$/, '')
    return args.map(source => ({ source: source.replace(/\/$/, ''), destination }))
  })
  const visited = new Set()
  function visit(filename) {
    if (!filename.startsWith(root + '/') || filename.includes('/node_modules/') || visited.has(filename)) return
    visited.add(filename)
    if (stagedRoot) assert.ok(fs.existsSync(path.join(stagedRoot, path.relative(root, filename))), `runtime dependency absent from staged tree: ${filename}`)
    const file = path.relative(root, filename).split(path.sep).join('/')
    for (const [index, rules] of ruleSets.entries()) assert.equal((IGNORE_FILES[index] === '.railwayignore' ? excludedByRailwayRules : excludedByRules)(file, rules), false, `required file excluded: ${file}`)
    assert.ok(copies.some(({ source, destination }) => {
      if (file === source) return destination === source || destination === path.posix.dirname(source)
      return file.startsWith(source + '/') && destination === source
    }), `required file not COPY'd at its runtime path: ${file}`)
    const localRequire = createRequire(filename)
    // Include lazy literal requires, as well as the executed module graph.
    if (/\.[cm]?js$/.test(filename)) for (const match of fs.readFileSync(filename, 'utf8').matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) visit(localRequire.resolve(match[1]))
    if (filename.endsWith('.mjs')) for (const match of fs.readFileSync(filename, 'utf8').matchAll(/from ['"](\.[^'"]+)['"]/g)) visit(localRequire.resolve(match[1]))
    for (const child of require.cache[filename]?.children || []) visit(child.filename)
  }
  const entry = require.resolve('../server/src/routes/hosted-tools')
  require(entry) // Import only: no server listen, database connection, or provider call.
  visit(entry)
  visit(path.join(root, 'server/src/index.js'))
  visit(path.join(root, 'server/src/schema.sql'))
  for (const name of ['AppleRootCA-G3.cer', 'AppleRootCA-G2.cer', 'AppleIncRootCertificate.cer']) visit(path.join(root, 'server/certs', name))
  visit(require.resolve('../server/src/mobile'))
  // Runtime data is not represented by require.cache. Check the intended
  // SQLite path even when this checkout lacks the ignored production artifact.
  for (const name of ['library.sqlite3', ...fs.readdirSync(path.join(root, 'resources/theology-retrieval')).filter(name => fs.statSync(path.join(root, 'resources/theology-retrieval', name)).isFile())]) visit(path.join(root, 'resources/theology-retrieval', name))
  return [...visited].map(file => path.relative(root, file)).sort()
}
module.exports = { checkDockerGraph, excludedByRules, excludedByRailwayRules, IGNORE_FILES }
