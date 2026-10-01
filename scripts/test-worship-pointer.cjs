const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const source = fs.readFileSync('src/components/WorshipStructure.tsx', 'utf8')
const handlers = source.slice(source.indexOf('  function onZone('), source.indexOf('  function resetView('))
const js = ts.transpileModule(handlers, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
function scene() {
  let captured = false
  const state = { az: 0, el: 0.5, selZone: null, drag: { current: null }, suppressZoneClick: { current: false }, setIsDragging() {},
    setAz(value) { state.az = value }, setEl(value) { state.el = value }, setSelZone(value) { state.selZone = value },
    containerRef: { current: { setPointerCapture() { captured = true }, hasPointerCapture() { return captured }, releasePointerCapture() { assert.ok(captured); captured = false } } },
  }
  vm.runInNewContext(js, state)
  // Chromium retargets a mouse click to the capturing container even when
  // pointerup releases capture. Model that at the pointerup boundary.
  return { state, pointer(type, x, y, buttons = 1) { state[type]({ clientX: x, clientY: y, pointerId: 1, button: 0, buttons, preventDefault() {} }) }, finish() { const target = captured ? 'container' : 'zone'; state.onPointerUp({ pointerId: 1 }); if (target === 'zone') state.onZone('court') } }
}
test('stationary mouse click selects a Temple zone without capture', () => {
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.finish()
  assert.equal(s.state.selZone, 'court')
})
test('small mouse jitter still selects a zone without rotating', () => {
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer('onPointerMove', 12, 11); s.finish()
  assert.equal(s.state.selZone, 'court'); assert.equal(s.state.az, 0)
})
test('drag rotates without selecting, including click delivered after release', () => {
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer('onPointerMove', 20, 10); s.finish(); s.state.onZone('court')
  assert.equal(s.state.selZone, null); assert.equal(s.state.az, 0.08)
  s.pointer('onPointerDown', 10, 10); s.finish(); assert.equal(s.state.selZone, 'court')
})
// Export real component handlers for a trusted Chromium mouse smoke test.
module.exports = { js }

test('release outside before drag threshold cannot arm later hover rotation', () => {
  for (const exit of ['onPointerLeave', 'onPointerUp']) {
    const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer(exit, 12, 10)
    assert.equal(s.state.drag.current, null, 'leave/cancel clears before another move')
    s.pointer('onPointerMove', 30, 10, 0)
    assert.equal(s.state.drag.current, null); assert.equal(s.state.az, 0)
  }
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer('onPointerMove', 30, 10, 0)
  assert.equal(s.state.drag.current, null); assert.equal(s.state.az, 0)
  assert.match(source, /onPointerLeave=\{onPointerLeave\}/)
  assert.match(source, /onPointerCancel=\{onPointerUp\}/)
})
test('captured drag continues across pointerleave', () => {
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer('onPointerMove', 20, 10)
  s.pointer('onPointerLeave', 25, 10); s.pointer('onPointerMove', 30, 10)
  assert.equal(s.state.az, 0.16); s.finish(); assert.equal(s.state.selZone, null)
})
test('buttons=0 after capture stops rotation and clears the drag', () => {
  const s = scene(); s.pointer('onPointerDown', 10, 10); s.pointer('onPointerMove', 30, 20)
  assert.notEqual(s.state.az, 0); assert.ok(s.state.drag.current)
  const { az, el } = s.state
  s.pointer('onPointerMove', 80, 70, 0)
  assert.equal(s.state.az, az); assert.equal(s.state.el, el); assert.equal(s.state.drag.current, null)
})
