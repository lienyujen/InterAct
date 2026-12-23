// Regression: delayed presenter expansion must not reveal the main window
// while a camera/quiz detail window is open. No Electron UI or API cost needed.
const fs = require('node:fs')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const path = require('node:path')

const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8').replaceAll('\r\n', '\n')
const calls = []
const mainWindow = {
  isDestroyed: () => false,
  isMinimized: () => true,
  isVisible: () => true,
  restore: () => calls.push('restore'),
  show: () => calls.push('show'),
  showInactive: () => calls.push('showInactive'),
  moveTop: () => calls.push('moveTop'),
  focus: () => calls.push('focus'),
  setAlwaysOnTop: () => calls.push('topmost'),
}
const context = {
  mainWindow, reportWindow: null,
  quizReviewWindow: { isDestroyed: () => false },
  presenterTopmostEnabled: true, TOPMOST_LEVEL: 'floating', CONTROL_RELATIVE_LEVEL: 1,
}
vm.createContext(context)
for (const name of ['reinforcePresenterTopmost', 'bringControlToFront']) {
  const start = source.indexOf(`function ${name}(`)
  assert.ok(start >= 0)
  const end = source.indexOf('\nfunction ', start + 1)
  vm.runInContext(source.slice(start, end), context)
}
context.bringControlToFront(false)
context.bringControlToFront(true)
context.reinforcePresenterTopmost()
assert.deepEqual(calls, [], 'An open detail window must suppress delayed show and topmost calls')

context.quizReviewWindow = { isDestroyed: () => true }
context.bringControlToFront(false)
assert.deepEqual(calls, ['restore', 'showInactive', 'moveTop'])
calls.length = 0
context.quizReviewWindow = null
context.bringControlToFront(true)
assert.deepEqual(calls, ['restore', 'show', 'moveTop', 'focus'])
calls.length = 0
context.reportWindow = {}
context.bringControlToFront(true)
assert.deepEqual(calls, [], 'Report window behavior must remain unchanged')

const windowEvents = new Map()
const rendererEvents = new Map()
let now = 100
let reloads = 0
let destroyed = false
const recoveredWindow = {
  getTitle: () => 'InterAct Presenter',
  once() {},
  on: (event, listener) => windowEvents.set(event, listener),
  isDestroyed: () => destroyed,
  webContents: {
    on(event, listener) {
      const listeners = rendererEvents.get(event) || []
      listeners.push(listener)
      rendererEvents.set(event, listeners)
    },
    setWindowOpenHandler() {},
    reload() { reloads++ },
  },
}
const exits = []
const recoveryContext = {
  APP_WINDOW_ICON_PATH: 'icon.ico', __dirname, path, mainWindow: null, isQuitting: false,
  Date: { now: () => now },
  BrowserWindow: function () { return recoveredWindow },
  applyTaskbarIdentity() {}, loadAppRoute() {},
  writeProcessExit: (name, details) => exits.push([name, details]),
}
for (const name of ['configureWebContents', 'createWindow']) {
  const start = source.indexOf(`function ${name}(`)
  const declaration = source.slice(start, source.indexOf('\n}\n', start) + 3)
  vm.runInNewContext(declaration, recoveryContext)
}
recoveryContext.createWindow()
function rendererExited(reason, exitCode = 1) {
  for (const listener of rendererEvents.get('render-process-gone')) listener(null, { reason, exitCode })
}
rendererExited('clean-exit', 0)
assert.equal(reloads, 0)
assert.equal(exits.length, 0)
rendererExited('crashed')
assert.equal(reloads, 1)
assert.equal(exits[0][0], 'desktop-renderer-gone')
assert.equal(exits[0][1].window, 'InterAct Presenter')
assert.equal(exits[0][1].exitCode, 1)
rendererExited('crashed')
assert.equal(reloads, 1, 'Repeated crashes must not cause a reload loop')
now += 61_000
rendererExited('killed')
assert.equal(reloads, 2)
now += 61_000
destroyed = true
rendererExited('crashed')
assert.equal(reloads, 2)
destroyed = false
recoveryContext.isQuitting = true
rendererExited('crashed')
assert.equal(reloads, 2)
console.log('PASS: detail window visibility, renderer diagnostics and bounded same-window recovery')
