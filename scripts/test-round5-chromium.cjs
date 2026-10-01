// Build and exercise real React components, with no app boot or remote services.
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
if (!process.versions.electron) {
  ;(async () => {
    const dir = fs.mkdtempSync(path.join(root, '.round5-browser-'))
    try {
      await (await import('vite')).build({ configFile: false, root: path.join(__dirname, 'fixtures/round5-browser'), base: './', build: { outDir: path.join(dir, 'dist'), emptyOutDir: true } })
      fs.mkdirSync(path.join(dir, 'profile'), { recursive: true })
      process.exitCode = await require('./run-electron-fixture.cjs').runFixture(dir, __filename)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })().catch(error => { console.error(error); process.exitCode = 1 })
} else {
  const { app, BrowserWindow, session } = require('electron')
  const assert = require('node:assert/strict')
  const dir = process.argv[2]
  app.setPath('userData', path.join(dir, 'profile'))
  app.disableHardwareAcceleration()
  app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }))
    const win = new BrowserWindow({ width: 1050, height: 900, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } })
    const js = code => win.webContents.executeJavaScript(code)
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
    let dragging = false
    async function event(type, x, y) { if (type === 'mouseDown') dragging = true; if (type === 'mouseUp') dragging = false; win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', modifiers: type === 'mouseMove' && dragging ? ['leftButtonDown'] : [], clickCount: 1 }); await pause(40) }
    try {
      await win.loadFile(path.join(dir, 'dist/index.html')); await pause(800)
      const point = await js(`(() => { const r = document.querySelector('.zone3d').getBoundingClientRect(); return { x:r.x+r.width/2,y:r.y+r.height/2 } })()`)
      const before = await js(`document.querySelector('.react-flow__node').style.transform`)
      const polygons = await js(`document.querySelector('.zone3d').innerHTML`)
      await event('mouseMove', point.x, point.y); await event('mouseDown', point.x, point.y); for (let step=1; step<=6; step++) await event('mouseMove', point.x+step*10, point.y+step*3); await event('mouseUp', point.x+60, point.y+20)
      assert.equal(await js(`document.querySelector('.react-flow__node').style.transform`), before, 'diagram drag moved React Flow node')
      assert.notEqual(await js(`document.querySelector('.zone3d').innerHTML`), polygons, 'diagram did not rotate')
      console.log('PASS real React Flow node stays fixed during trusted Temple drag')
      const header = await js(`(() => { const r = document.querySelector('.react-flow__node').getBoundingClientRect(); return {x:r.x+80,y:r.y+15} })()`)
      await event('mouseDown', header.x, header.y)
      for (let step=1; step<=6; step++) await event('mouseMove', header.x+step*8, header.y+step*3)
      await event('mouseUp', header.x+48, header.y+18)
      assert.notEqual(await js(`document.querySelector('.react-flow__node').style.transform`), before, 'header drag must still move the Desk tile')
      console.log('PASS tile header remains draggable')
      await js('new Promise(resolve => setTimeout(resolve, 0))')
      await js(`document.querySelector('[data-tip="PASSAGE HISTORY"]').click()`); await pause(1000)
      const geometry = await js(`(() => {
        const heading = [...document.querySelectorAll('h2')].find(e => e.textContent === 'Passages');
        const drawer = heading.closest('div[style*="position: fixed"]');
        const label = [...drawer.querySelectorAll('div')].find(e => e.textContent === 'John 3:16');
        const item = label.parentElement.parentElement; const r = item.getBoundingClientRect();
        const hit = document.elementFromPoint(r.x + 8, r.y + r.height/2);
        return { height: drawer.getBoundingClientRect().height, viewport: innerHeight, hit: hit === item, x:r.x+8, y:r.y+r.height/2 };
      })()`)
      assert.equal(geometry.height, geometry.viewport, 'History is constrained by blurred header')
      assert.equal(geometry.hit, true, 'History item is not hittable')
      await event('mouseDown', geometry.x, geometry.y); await event('mouseUp', geometry.x, geometry.y)
      assert.equal(await js('window.loadedHistory'), true)
      console.log('PASS History fills viewport and trusted click loads item beneath blurred header')
      await js(`document.querySelector('#series-test').click()`); await pause(200)
      await js(`[...document.querySelectorAll('button')].find(b => b.textContent.includes('Fixture series')).click()`); await pause(200)
      for (const [failure, expected] of [['429 Too many requests', 'Too many requests'], ['413', 'too large'], ['offline', 'Cannot reach']]) {
        const calls = await js('window.seriesCalls')
        await js(`window.seriesFailure = ${JSON.stringify(failure)}; [...document.querySelectorAll('button')].find(b => b.textContent.includes('SYNTHESIZE SERIES ARC')).click()`); await pause(100)
        const alert = await js(`document.querySelector('[role="alert"]')?.textContent`)
        assert.equal(await js('window.seriesCalls'), calls + 1)
        assert.ok(alert?.includes(expected), `expected ${expected}, got ${alert}`)
        assert.match(alert, /Retry/)
        await js(`window.seriesFailure = 'offline'; [...document.querySelector('[role="alert"]').querySelectorAll('button')].find(b => b.textContent.includes('Retry')).click()`); await pause(100)
        assert.equal(await js('window.seriesCalls'), calls + 2)
        assert.match(await js(`document.querySelector('[role="alert"]')?.textContent`), /Cannot reach/)
      }
      console.log('PASS real Series panel shows 429, 413 and offline errors with retry')
      win.destroy(); app.exit(0)
    } catch (error) { console.error(error); win.destroy(); app.exit(1) }
  }).catch(error => { console.error(error); app.exit(1) })
}
