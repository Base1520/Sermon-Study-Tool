if (!process.versions.electron) {
  const fs = require('node:fs'), path = require('node:path')
  const dir = fs.mkdtempSync(path.join(process.cwd(), '.pointer-browser-'))
  require('./run-electron-fixture.cjs').runFixture(dir, __filename)
    .then(code => { process.exitCode = code })
    .catch(error => { fs.rmSync(dir, { recursive: true, force: true }); console.error(error); process.exitCode = 1 })
} else {
// Isolated Chromium event test: no app boot, network, credentials, or providers.
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const ts = require('typescript')
const dir = process.argv[2]
app.setPath('userData', dir)
app.disableHardwareAcceleration()
app.whenReady().then(async () => {
  const source = fs.readFileSync('src/components/WorshipStructure.tsx', 'utf8')
  const handlers = ts.transpileModule(source.slice(source.indexOf('  function onZone('), source.indexOf('  function resetView(')), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
  const win = new BrowserWindow({ width: 400, height: 400, show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } })
  const html = `<div id="container" style="width:300px;height:300px;touch-action:none"><svg width="300" height="300"><g id="zone"><rect x="20" y="20" width="200" height="200" /></g></svg></div><script>
  let az=0,el=0.5,selZone=null; const drag={current:null},suppressZoneClick={current:false},containerRef={current:document.getElementById('container')};
  const setAz=v=>az=v,setEl=v=>el=v,setSelZone=v=>selZone=v,setIsDragging=()=>{};
  ${handlers}
  containerRef.current.addEventListener('pointerdown',onPointerDown);containerRef.current.addEventListener('pointermove',onPointerMove);containerRef.current.addEventListener('pointerup',onPointerUp);
  document.getElementById('zone').addEventListener('click',e=>{window.trusted=e.isTrusted;onZone('court')});
  window.result=()=>({az,selZone,trusted:window.trusted});</script>`
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
  const pause = () => new Promise(resolve => setTimeout(resolve, 30))
  let dragging = false
    async function event(type, x, y) { if (type === 'mouseDown') dragging = true; if (type === 'mouseUp') dragging = false; win.webContents.sendInputEvent({ type, x, y, button: 'left', modifiers: type === 'mouseMove' && dragging ? ['leftButtonDown'] : [], clickCount: 1 }); await pause() }
  try {
    await event('mouseMove', 60, 60); await event('mouseDown', 60, 60); await event('mouseUp', 60, 60)
    let result = await win.webContents.executeJavaScript('result()')
    if (result.selZone !== 'court' || !result.trusted) throw new Error('stationary trusted click did not select zone')
    console.log('PASS trusted Chromium mouse click selects zone')
    await win.webContents.executeJavaScript('setSelZone(null)')
    await event('mouseDown', 60, 60); await event('mouseMove', 62, 61); await event('mouseUp', 62, 61)
    result = await win.webContents.executeJavaScript('result()')
    if (result.selZone !== 'court' || result.az !== 0) throw new Error('small trusted jitter failed to select without rotating')
    console.log('PASS trusted Chromium shaky click selects zone without rotation')
    await win.webContents.executeJavaScript('setSelZone(null)')
    await event('mouseDown', 60, 60); for (let x=70; x<=100; x+=10) await event('mouseMove', x, 60); await event('mouseUp', 100, 60)
    result = await win.webContents.executeJavaScript('result()')
    if (result.selZone !== null || result.az === 0) throw new Error('drag failed to rotate or selected zone')
    console.log('PASS trusted Chromium mouse drag rotates without selection')
    win.destroy(); fs.rmSync(dir, { recursive: true, force: true }); app.exit(0)
  } catch (error) { console.error(error); win.destroy(); fs.rmSync(dir, { recursive: true, force: true }); app.exit(1) }
}).catch(error => { console.error(error); fs.rmSync(dir, { recursive: true, force: true }); app.exit(1) })
app.on('will-quit', () => fs.rmSync(dir, { recursive: true, force: true }))

}
