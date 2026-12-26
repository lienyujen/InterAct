const { app, BrowserWindow, crashReporter, desktopCapturer, ipcMain, screen, shell, systemPreferences } = require('electron')
const { fitAndCentre, overlayBoundsFor } = require('./windowPlacement.cjs')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const portableConfig = require('./portableConfig.cjs')
const { registerDesktopUpdates, fetchBackendRevision } = require('./desktopUpdates.cjs')

function logFatalError(scope, error) {
  const message = `[${new Date().toISOString()}] [${scope}] ${error?.stack || error}\n`
  console.error(message)
  try {
    fs.appendFileSync(path.join(app.getPath('userData'), 'crash.log'), message)
  } catch {
    // Best-effort logging only; never let logging itself crash the process.
  }
}

function writeDiagnostic(details) {
  try {
    const logPath = path.join(app.getPath('userData'), 'diagnostics.log')
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) {
      if (fs.existsSync(`${logPath}.previous`)) fs.rmSync(`${logPath}.previous`)
      fs.renameSync(logPath, `${logPath}.previous`)
    }
    const safeDetails = details && typeof details === 'object' ? details : { event: String(details) }
    fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...safeDetails })}\n`)
  } catch {
    // Best-effort logging only; never interrupt a live class.
  }
}

// Without these, any uncaught error anywhere in the main process (e.g. a timer
// callback touching an already-destroyed BrowserWindow) exits the whole app
// instantly with no dialog and no trace — every window vanishes mid-class.
process.on('uncaughtException', (error) => logFatalError('uncaughtException', error))
process.on('unhandledRejection', (reason) => logFatalError('unhandledRejection', reason))

// This app hides/shows several BrowserWindows constantly (overlay keep-alive
// every 750ms, presenter panel expand/collapse). Chromium's native window
// occlusion tracking throttles rendering for windows it thinks are covered,
// which fights that pattern; disable it like other frequently-hidden apps do.
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

if (process.platform === 'win32') {
  try {
    crashReporter.start({ uploadToServer: false })
  } catch (error) {
    logFatalError('crashReporter', error)
  }
}

function writeProcessExit(event, details) {
  writeDiagnostic({
    event,
    ...details,
    electron: process.versions.electron,
    os: os.release(),
  })
}

app.on('child-process-gone', (_event, details) => {
  if (details.reason === 'clean-exit') return
  writeProcessExit('desktop-child-process-gone', {
    type: details.type, reason: details.reason, exitCode: details.exitCode,
  })
})

const isDesktopDev = process.env.INTERACT_DESKTOP_DEV === '1'
const APP_USER_MODEL_ID = 'tw.interact.presenter.desktop'
const APP_WINDOW_ICON_PATH = !app.isPackaged
  ? path.join(__dirname, '..', 'build', 'icon.ico')
  : path.join(process.resourcesPath, 'icon.ico')
const APP_EXECUTABLE_PATH = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
const PORTABLE_CONFIG_DIRECTORY = portableConfig.configDirectory({
  packaged: app.isPackaged, platform: process.platform,
  executablePath: APP_EXECUTABLE_PATH, appPath: app.getAppPath(),
})
// The taskbar's relaunch icon is a separate Shell property from BrowserWindow's
// icon. Use the shipped ICO, not an EXE path cached from an older portable build.
const APP_RELAUNCH_ICON_PATH = APP_WINDOW_ICON_PATH
const CONTROL_COLLAPSED = { width: 194, height: 242 }
const CONTROL_EXPANDED = { width: 420, height: 760 }
const CONTROL_WITH_SETTINGS = { width: 1100, height: 760 }
const WINDOW_MARGIN = 12
const TOPMOST_LEVEL = 'screen-saver'
const CONTROL_RELATIVE_LEVEL = 6
const OVERLAY_RELATIVE_LEVEL = 2
const WORD_CLOUD_RELATIVE_LEVEL = 4
const QUIZ_REVIEW_RELATIVE_LEVEL = 5
const ROSTER_RELATIVE_LEVEL = 5

// setAppDetails is Windows-only. On macOS the method does not exist at all, so
// calling it takes down window creation before anything is shown. What it sets —
// the taskbar identity, so a pinned InterAct relaunches the real executable
// instead of the temp copy a portable build runs from — has no counterpart on a
// platform where the app is a bundle in /Applications.
function applyTaskbarIdentity(win) {
  if (process.platform !== 'win32') return
  win.setIcon(APP_WINDOW_ICON_PATH)
  win.setAppDetails({
    appId: APP_USER_MODEL_ID,
    appIconPath: APP_RELAUNCH_ICON_PATH,
    appIconIndex: 0,
    relaunchCommand: `"${APP_EXECUTABLE_PATH}"`,
    relaunchDisplayName: 'InterAct',
  })
}

function openScreenCaptureSettings() {
  shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
}

// `not-determined` must be allowed through once: desktopCapturer.getSources()
// is what makes macOS show its first consent prompt and add InterAct to the
// Screen Recording list. Blocking it here meant a first-time Mac could never
// grant access because the app was not yet present in System Settings.
function assertScreenCaptureIsNotBlocked() {
  if (process.platform !== 'darwin') return
  const status = systemPreferences.getMediaAccessStatus('screen')
  if (status !== 'denied' && status !== 'restricted') return
  openScreenCaptureSettings()
  throw new Error('macOS 已阻擋 InterAct 擷取螢幕。請在「系統設定 → 隱私權與安全性 → 螢幕與系統音訊錄製」允許 InterAct，然後重新啟動程式。')
}

app.setAppUserModelId(APP_USER_MODEL_ID)

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function requireUuid(value, label = 'session') {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} identifier.`)
  }
  return value
}

function configureWebContents(window) {
  const title = window.getTitle()
  window.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    if (reason === 'clean-exit') return
    writeProcessExit('desktop-renderer-gone', { window: title, reason, exitCode })
  })

  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') void shell.openExternal(parsed.toString())
    } catch {
      // Malformed external URLs are ignored.
    }
    return { action: 'deny' }
  })

  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault()
  })
}

let mainWindow = null
let overlayWindow = null
let overlayKeepAliveTimer = null
let overlayVisibilitySuppressed = false
let reportWindow = null
let wordCloudWindow = null
let rosterWindow = null
let quizReviewWindow = null
let lastControlBounds = null
let isQuitting = false
let latestLotteryEvent = null
let presenterTopmostEnabled = false

function appUrl(hash) {
  return isDesktopDev ? `http://127.0.0.1:5173/#${hash}` : null
}

function loadAppRoute(window, hash) {
  if (isDesktopDev) {
    return window.loadURL(appUrl(hash))
  }

  return window.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { hash })
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 540,
    height: 680,
    minWidth: 194,
    minHeight: 242,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    alwaysOnTop: false,
    skipTaskbar: false,
    show: false,
    title: 'InterAct Presenter',
    icon: APP_WINDOW_ICON_PATH,
    backgroundColor: '#00000000',
    webPreferences: {
      // The controls spend most of a class collapsed to a corner or hidden
      // behind the overlay, and Chromium throttles a hidden window's timers
      // down to about one a minute. That is below the rate the realtime
      // connection has to be serviced at, so the socket would be dropped and
      // the class told their teacher had left while the teacher was mid-lesson.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())

  applyTaskbarIdentity(mainWindow)
  configureWebContents(mainWindow)

  loadAppRoute(mainWindow, '/presenter/new')

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl) => {
    console.error('InterAct failed to load', { errorCode, errorDescription, validatedUrl })
  })

  const controlWindow = mainWindow
  let lastRecoveryAt = null
  controlWindow.webContents.on('render-process-gone', (_event, { reason }) => {
    if (isQuitting || controlWindow.isDestroyed() || !['crashed', 'abnormal-exit', 'oom', 'killed'].includes(reason)) return
    const now = Date.now()
    if (lastRecoveryAt !== null && now - lastRecoveryAt < 60_000) return
    lastRecoveryAt = now
    // Reload the same HashRouter URL so a renderer crash does not end the class.
    controlWindow.webContents.reload()
  })

  mainWindow.on('restore', () => {
    setTimeout(() => bringControlToFront(true), 60)
  })

  mainWindow.on('move', () => {
    if (lastControlBounds) lastControlBounds = mainWindow.getBounds()
    scheduleFollowControlDisplay()
  })

  mainWindow.on('will-resize', (event) => {
    event.preventDefault()
  })

  mainWindow.on('closed', () => {
    mainWindow = null
    closeOverlayWindow()
    wordCloudWindow?.close()
    wordCloudWindow = null
    rosterWindow?.close()
    rosterWindow = null
    quizReviewWindow?.close()
    quizReviewWindow = null
  })
}

function setPresenterTopmost(enabled) {
  presenterTopmostEnabled = Boolean(enabled)
  if (!mainWindow || mainWindow.isDestroyed()) return
  mainWindow.setAlwaysOnTop(enabled, TOPMOST_LEVEL, enabled ? CONTROL_RELATIVE_LEVEL : 0)
}

function reinforcePresenterTopmost() {
  if (
    !presenterTopmostEnabled
    || !mainWindow
    || mainWindow.isDestroyed()
    || mainWindow.isMinimized()
    || !mainWindow.isVisible()
    || reportWindow
    || (quizReviewWindow && !quizReviewWindow.isDestroyed())
  ) return
  mainWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, CONTROL_RELATIVE_LEVEL)
  mainWindow.moveTop()
}

function bringControlToFront(focus = false) {
  if (!mainWindow || mainWindow.isDestroyed() || reportWindow) return
  // Delayed expand/restore callbacks can run after the detail window hid us.
  // Keep the presenter hidden until that window's closed handler restores it.
  if (quizReviewWindow && !quizReviewWindow.isDestroyed()) return

  if (mainWindow.isMinimized()) mainWindow.restore()
  if (focus) mainWindow.show()
  else mainWindow.showInactive()
  mainWindow.moveTop()
  if (focus) mainWindow.focus()
}

function showOverlayInactive() {
  if (overlayVisibilitySuppressed || !overlayWindow || overlayWindow.isDestroyed()) return

  overlayWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, OVERLAY_RELATIVE_LEVEL)
  overlayWindow.showInactive()
  overlayWindow.moveTop()
}

function stopOverlayKeepAlive() {
  if (overlayKeepAliveTimer) clearInterval(overlayKeepAliveTimer)
  overlayKeepAliveTimer = null
}

function startOverlayKeepAlive() {
  stopOverlayKeepAlive()
  overlayKeepAliveTimer = setInterval(() => {
    reinforcePresenterTopmost()
    if (overlayVisibilitySuppressed || !overlayWindow || overlayWindow.isDestroyed()) return
    const targetDisplay = displayForBounds(safeBounds(mainWindow))
    const bounds = overlayWindow.getBounds()
    if (
      bounds.x !== targetDisplay.bounds.x
      || bounds.y !== targetDisplay.bounds.y
      || bounds.width !== targetDisplay.bounds.width
      || bounds.height !== targetDisplay.bounds.height
    ) overlayWindow.setBounds(targetDisplay.bounds, false)
    showOverlayInactive()
  }, 750)
}

function closeOverlayWindow() {
  stopOverlayKeepAlive()
  const target = overlayWindow
  overlayWindow = null
  if (target && !target.isDestroyed()) target.close()
}

// The danmaku belongs on whichever screen the class is watching, and that is
// whichever screen the teacher has dragged the controls to. The overlay used to
// take the display the session started on and stay there for the rest of the
// lesson: move the controls to the projector and the danmaku carried on flying
// across the laptop, where nobody was looking. Capture never had this problem
// because it works the target display out afresh every time.
//
// Compares bounds rather than display ids, so a resolution change on the screen
// it is already on moves it too.
function followControlDisplay() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  const targetDisplay = displayForBounds(safeBounds(mainWindow))
  if (!targetDisplay) return
  const wanted = overlayBoundsFor(targetDisplay.bounds, safeBounds(overlayWindow))
  if (wanted) overlayWindow.setBounds(wanted)
}

// 'move' fires continuously while a window is dragged, and setBounds on another
// window during that is both wasteful and visibly jittery. Settle first.
let followTimer = null
function scheduleFollowControlDisplay() {
  if (followTimer) clearTimeout(followTimer)
  followTimer = setTimeout(() => {
    followTimer = null
    followControlDisplay()
  }, 150)
}

function createOverlayWindow(sessionId) {
  closeOverlayWindow()
  overlayVisibilitySuppressed = false
  latestLotteryEvent = null
  const targetDisplay = displayForBounds(safeBounds(mainWindow))

  const nextOverlayWindow = new BrowserWindow({
    ...targetDisplay.bounds,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: false,
    resizable: false,
    maximizable: false,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      contextIsolation: true,
      backgroundThrottling: false,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  overlayWindow = nextOverlayWindow
  configureWebContents(nextOverlayWindow)

  nextOverlayWindow.setIgnoreMouseEvents(true, { forward: true })
  nextOverlayWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, OVERLAY_RELATIVE_LEVEL)
  nextOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  loadAppRoute(nextOverlayWindow, `/desktop-overlay/${sessionId}`)
  nextOverlayWindow.once('ready-to-show', () => {
    showOverlayInactive()
    startOverlayKeepAlive()
    setTimeout(bringControlToFront, 60)
  })
  nextOverlayWindow.on('closed', () => {
    if (overlayWindow === nextOverlayWindow) {
      overlayWindow = null
      stopOverlayKeepAlive()
    }
  })
}

function createReportWindow(sessionId, generate = false) {
  if (reportWindow && !reportWindow.isDestroyed()) {
    if (reportWindow.isMinimized()) reportWindow.restore()
    reportWindow.show()
    reportWindow.moveTop()
    reportWindow.focus()
    return
  }

  mainWindow?.hide()
  overlayVisibilitySuppressed = true
  overlayWindow?.hide()

  const reportPlacement = fitAndCentre(displayForBounds(safeBounds(mainWindow)).workArea, 1120, 820, 12)
  reportWindow = new BrowserWindow({
    ...reportPlacement,
    minWidth: 840,
    minHeight: 620,
    frame: false,
    show: false,
    resizable: true,
    maximizable: true,
    backgroundColor: '#f7f8fb',
    title: 'InterAct 課堂互動報告',
    icon: APP_WINDOW_ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })

  applyTaskbarIdentity(reportWindow)
  configureWebContents(reportWindow)

  loadAppRoute(reportWindow, `/session-report/${sessionId}${generate ? '?generate=1' : ''}`)
  reportWindow.once('ready-to-show', () => {
    reportWindow?.show()
    reportWindow?.focus()
  })
  reportWindow.on('close', (event) => {
    if (isQuitting) return
    event.preventDefault()
    isQuitting = true
    app.quit()
  })
  reportWindow.on('closed', () => {
    reportWindow = null
  })
}

function createRosterWindow(sessionId) {
  if (rosterWindow && !rosterWindow.isDestroyed()) {
    // Minimised means it was put aside rather than finished with, so bring it
    // back instead of closing something the presenter cannot see.
    if (rosterWindow.isMinimized()) {
      rosterWindow.restore()
      rosterWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, ROSTER_RELATIVE_LEVEL)
      rosterWindow.show()
      rosterWindow.moveTop()
      rosterWindow.focus()
      return
    }
    // Otherwise the count behaves like the toggle it looks like: a second click
    // puts the roster away again.
    rosterWindow.close()
    return
  }

  const control = safeBounds(mainWindow)
  const targetDisplay = displayForBounds(control)
  const area = targetDisplay.workArea
  const width = 380
  const height = Math.min(700, Math.max(400, area.height - 120))
  // Sits beside the control panel rather than over it, so the roster can stay
  // open while the presenter keeps working. Falls to the right only when there
  // is no room on the left.
  const gap = 12
  const leftX = control.x - width - gap
  const x = leftX >= area.x ? leftX : Math.min(control.x + control.width + gap, area.x + area.width - width)
  const y = Math.min(Math.max(control.y, area.y), area.y + area.height - height)

  rosterWindow = new BrowserWindow({
    width,
    height,
    x: Math.round(x),
    y: Math.round(y),
    minWidth: 260,
    minHeight: 280,
    frame: false,
    show: false,
    resizable: true,
    alwaysOnTop: true,
    backgroundColor: '#ffffff',
    title: 'InterAct 線上名單',
    icon: APP_WINDOW_ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })

  applyTaskbarIdentity(rosterWindow)
  configureWebContents(rosterWindow)
  rosterWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, ROSTER_RELATIVE_LEVEL)

  loadAppRoute(rosterWindow, `/roster/${sessionId}`)
  rosterWindow.once('ready-to-show', () => {
    rosterWindow?.show()
    rosterWindow?.moveTop()
  })
  rosterWindow.on('closed', () => {
    rosterWindow = null
  })
}

function createWordCloudWindow(sessionId) {
  if (wordCloudWindow && !wordCloudWindow.isDestroyed()) {
    if (wordCloudWindow.isMinimized()) wordCloudWindow.restore()
    wordCloudWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, WORD_CLOUD_RELATIVE_LEVEL)
    mainWindow?.hide()
    wordCloudWindow.show()
    wordCloudWindow.moveTop()
    wordCloudWindow.focus()
    return
  }

  const targetDisplay = displayForBounds(safeBounds(mainWindow))
  // Capped as it always was: a word cloud stretched across a 2560 wide
  // projector is mostly whitespace.
  const placement = fitAndCentre(
    targetDisplay.workArea,
    Math.min(1180, Math.max(860, targetDisplay.workArea.width - 120)),
    Math.min(780, Math.max(600, targetDisplay.workArea.height - 120)),
    12,
  )
  wordCloudWindow = new BrowserWindow({
    ...placement,
    minWidth: 760,
    minHeight: 520,
    frame: false,
    show: false,
    resizable: true,
    maximizable: true,
    alwaysOnTop: true,
    backgroundColor: '#0b1020',
    title: 'InterAct 彈幕文字雲',
    icon: APP_WINDOW_ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })

  applyTaskbarIdentity(wordCloudWindow)
  configureWebContents(wordCloudWindow)
  wordCloudWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, WORD_CLOUD_RELATIVE_LEVEL)

  loadAppRoute(wordCloudWindow, `/word-cloud/${sessionId}`)
  wordCloudWindow.once('ready-to-show', () => {
    overlayVisibilitySuppressed = true
    overlayWindow?.hide()
    mainWindow?.hide()
    wordCloudWindow?.show()
    wordCloudWindow?.moveTop()
    wordCloudWindow?.focus()
  })
  wordCloudWindow.on('closed', () => {
    wordCloudWindow = null
    overlayVisibilitySuppressed = false
    showOverlayInactive()
    // Focused, not merely shown: closing the word cloud is the presenter asking
    // for the controls back, and they were hidden rather than sent behind, so
    // they return to whatever screen they were left on.
    setTimeout(() => bringControlToFront(true), 60)
  })
}

function createQuestionDetailWindow(route, title, joinDisplay = false) {
  const loadDetail = (window) => {
    void loadAppRoute(window, route).catch(error => {
      if (error?.code === 'ERR_ABORTED' || window.isDestroyed()) return
      console.error('detail window navigation failed', { message: error?.message })
      window.close()
    })
  }
  const workArea = displayForBounds(safeBounds(mainWindow)).workArea
  const bounds = fitAndCentre(
    workArea,
    Math.max(joinDisplay ? 0 : 800, Math.round(workArea.width * 0.8)),
    Math.max(joinDisplay ? 0 : 600, Math.round(workArea.height * 0.8)),
    joinDisplay ? 0 : 12,
  )
  if (quizReviewWindow && !quizReviewWindow.isDestroyed()) {
    overlayVisibilitySuppressed = true
    overlayWindow?.hide()
    mainWindow?.hide()
    loadDetail(quizReviewWindow)
    if (quizReviewWindow.isMinimized()) quizReviewWindow.restore()
    if (joinDisplay) {
      quizReviewWindow.setMinimumSize(0, 0)
      quizReviewWindow.setBounds(bounds)
    } else {
      quizReviewWindow.setMinimumSize(760, 520)
    }
    quizReviewWindow.show()
    quizReviewWindow.moveTop()
    quizReviewWindow.focus()
    return
  }

  overlayVisibilitySuppressed = true
  overlayWindow?.hide()
  mainWindow?.hide()

  const nextQuizReviewWindow = new BrowserWindow({
    ...bounds,
    minWidth: joinDisplay ? 0 : 760,
    minHeight: joinDisplay ? 0 : 520,
    frame: false,
    show: false,
    resizable: true,
    maximizable: true,
    alwaysOnTop: true,
    backgroundColor: '#f7f8fb',
    title,
    icon: APP_WINDOW_ICON_PATH,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  })
  quizReviewWindow = nextQuizReviewWindow
  applyTaskbarIdentity(nextQuizReviewWindow)
  configureWebContents(nextQuizReviewWindow)
  nextQuizReviewWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, QUIZ_REVIEW_RELATIVE_LEVEL)
  loadDetail(nextQuizReviewWindow)
  // A detail window that dies takes the presenter's controls with it, because
  // they were hidden to make room for it — so the presenter is left with no
  // window at all and calls it a crash. None of this should ever fire; if it
  // does, it says which of the three things went wrong and puts the controls
  // back rather than leaving the room staring at nothing.
  nextQuizReviewWindow.webContents.on('did-fail-load', (_event, code, description, url) => {
    console.error('detail window failed to load', { route, code, description, url })
  })
  nextQuizReviewWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('detail window renderer gone', { route, ...details })
    if (!nextQuizReviewWindow.isDestroyed()) nextQuizReviewWindow.close()
  })
  nextQuizReviewWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('detail window preload failed', { route, preloadPath, message: error?.message })
  })
  // Anything the page itself throws. Without this a blank window is the only
  // symptom of an error the renderer printed to a console nobody can open.
  nextQuizReviewWindow.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) console.error('detail window console', { route, message, line, sourceId })
  })

  nextQuizReviewWindow.once('ready-to-show', () => {
    nextQuizReviewWindow.show()
    nextQuizReviewWindow.moveTop()
    nextQuizReviewWindow.focus()
  })
  nextQuizReviewWindow.on('closed', () => {
    if (quizReviewWindow === nextQuizReviewWindow) quizReviewWindow = null
    overlayVisibilitySuppressed = false
    showOverlayInactive()
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show()
      mainWindow.moveTop()
      mainWindow.focus()
    }
  })
}

// A destroyed BrowserWindow still passes a truthy/non-null check, but calling
// any method on it (e.g. getBounds) throws. Route every bounds read through
// here so a window torn down mid-tick can never throw an uncaught exception.
function safeBounds(window) {
  return window && !window.isDestroyed() ? window.getBounds() : null
}

function displayForBounds(bounds) {
  return screen.getDisplayMatching(bounds || safeBounds(mainWindow) || screen.getPrimaryDisplay().bounds)
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(value, maximum))
}

function setControlBounds(expanded, snapToTopRight = false, settingsOpen = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return

  const size = settingsOpen ? CONTROL_WITH_SETTINGS : expanded ? CONTROL_EXPANDED : CONTROL_COLLAPSED
  const current = lastControlBounds || safeBounds(mainWindow) || screen.getPrimaryDisplay().workArea
  const display = displayForBounds(current)
  const workArea = display.workArea
  // A window bigger than the screen has room for is one whose buttons are off
  // the bottom edge: 設定 asks for 760 and a 1366x768 laptop has 728.
  const width = Math.min(size.width, workArea.width - WINDOW_MARGIN * 2)
  const height = Math.min(size.height, workArea.height - WINDOW_MARGIN * 2)
  const right = snapToTopRight ? workArea.x + workArea.width - WINDOW_MARGIN : current.x + current.width
  const x = clamp(right - width, workArea.x + WINDOW_MARGIN, workArea.x + workArea.width - width - WINDOW_MARGIN)
  const y = snapToTopRight
    ? workArea.y + WINDOW_MARGIN
    : clamp(current.y, workArea.y + WINDOW_MARGIN, workArea.y + workArea.height - height - WINDOW_MARGIN)

  const bounds = { x, y, width, height }
  mainWindow.setBounds(bounds, true)
  lastControlBounds = bounds
}

async function listCaptureSources(targetDisplay = screen.getPrimaryDisplay(), types = ['screen', 'window']) {
  assertScreenCaptureIsNotBlocked()
  const captureWidth = Math.round(targetDisplay.size.width * targetDisplay.scaleFactor)
  const captureHeight = Math.round(targetDisplay.size.height * targetDisplay.scaleFactor)
  const sources = await desktopCapturer.getSources({
    types,
    thumbnailSize: {
      width: Math.max(1920, captureWidth),
      height: Math.max(1080, captureHeight),
    },
    fetchWindowIcons: types.includes('window'),
  })

  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    openScreenCaptureSettings()
    throw new Error('macOS 尚未完成螢幕擷取授權。請允許 InterAct；若剛剛已允許，請重新啟動程式後再截圖。')
  }

  if (!sources.length) throw new Error('系統沒有回傳任何可截取的螢幕。請確認外接螢幕仍連線，然後再試一次。')

  return sources.map((source) => ({
    id: source.id,
    displayId: source.display_id || null,
    name: source.name,
    width: source.thumbnail.getSize().width,
    height: source.thumbnail.getSize().height,
    thumbnailDataUrl: source.thumbnail.toDataURL(),
    appIconDataUrl: source.appIcon?.toDataURL() || null,
  }))
}

function captureSourceForDisplay(sources, targetDisplay) {
  const exactDisplayId = sources.find((source) => source.displayId === String(targetDisplay.id))
  if (exactDisplayId) return exactDisplayId

  // display_id is the only guaranteed mapping, but older macOS/Electron builds
  // may leave it empty for an external display. Prefer the source whose pixel
  // shape matches the target instead of assuming source order equals Screen
  // API order (Electron explicitly does not guarantee that numbering).
  const expectedWidth = Math.round(targetDisplay.size.width * targetDisplay.scaleFactor)
  const expectedHeight = Math.round(targetDisplay.size.height * targetDisplay.scaleFactor)
  const expectedRatio = expectedWidth / Math.max(1, expectedHeight)
  const sizedSources = sources.filter((source) => source.width > 0 && source.height > 0)
  if (!sizedSources.length) return null

  return [...sizedSources].sort((left, right) => {
    const leftRatio = Math.abs((left.width / left.height) - expectedRatio)
    const rightRatio = Math.abs((right.width / right.height) - expectedRatio)
    const leftSize = Math.abs(left.width - expectedWidth) + Math.abs(left.height - expectedHeight)
    const rightSize = Math.abs(right.width - expectedWidth) + Math.abs(right.height - expectedHeight)
    return (leftRatio - rightRatio) || (leftSize - rightSize)
  })[0]
}

function fromPresenterHome(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return false
  const url = event.sender.getURL()
  return Boolean(url && event.senderFrame === event.sender.mainFrame && new URL(url).hash.split('?')[0] === '#/presenter/new')
}

registerDesktopUpdates({ app, ipcMain, shell,
  assetPrefix: app.getName() === 'InterActPlus' ? 'InterActPlus' : 'InterAct',
  portable: Boolean(process.env.PORTABLE_EXECUTABLE_FILE), fromHome: fromPresenterHome,
})
ipcMain.handle('update:backend-revision', (event, ref, key) => {
  if (!fromPresenterHome(event)) throw new Error('請回到首頁再檢查課堂功能。')
  return fetchBackendRevision(ref, key)
})

ipcMain.on('config:read-portable', (event) => {
  event.returnValue = portableConfig.readConfig(PORTABLE_CONFIG_DIRECTORY)
})
ipcMain.on('config:write-portable', (event, input) => {
  event.returnValue = portableConfig.writeConfig(PORTABLE_CONFIG_DIRECTORY, input)
})

ipcMain.handle('window:presenter-mode', (_event, sessionId) => {
  if (!mainWindow) return
  requireUuid(sessionId)
  setPresenterTopmost(true)
  setControlBounds(false, true)
  createOverlayWindow(sessionId)
})

ipcMain.handle('diagnostics:write', (_event, details) => {
  writeDiagnostic(details)
})

// The Supabase Management API sends no CORS headers, so the renderer cannot call
// it. Proxy those requests through the main process, which is not subject to
// CORS — restricted to that one host so this cannot become a general fetch hole.
ipcMain.handle('supabase:management', async (_event, request) => {
  const { path: requestPath, method = 'GET', token, json, files, metadata } = request || {}
  if (typeof requestPath !== 'string' || !requestPath.startsWith('/v1/projects/')) {
    return { ok: false, status: 0, body: 'Refused: unsupported management path.' }
  }
  if (typeof token !== 'string' || !token) {
    return { ok: false, status: 0, body: 'Refused: missing token.' }
  }

  let body
  const headers = { Authorization: `Bearer ${token}` }
  if (Array.isArray(files)) {
    const form = new FormData()
    form.append('metadata', JSON.stringify(metadata || {}))
    for (const file of files) {
      form.append('file', new File([file.contents], file.name))
    }
    body = form
  } else if (json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(json)
  }

  try {
    const response = await fetch(`https://api.supabase.com${requestPath}`, { method, headers, body })
    return { ok: response.ok, status: response.status, body: await response.text() }
  } catch (error) {
    return { ok: false, status: 0, body: error instanceof Error ? error.message : 'request failed' }
  }
})

ipcMain.handle('window:set-expanded', (_event, expanded, settingsOpen = false, interactiveOpen = false) => {
  // Reapplying always-on-top closes native Windows select popups. Temporarily
  // suspend the presenter topmost reinforcement while settings are interactive.
  setPresenterTopmost(!(settingsOpen || interactiveOpen))
  setControlBounds(Boolean(expanded), false, settingsOpen)
  setTimeout(() => bringControlToFront(false), 30)
})

ipcMain.handle('lottery:set-interactive', (_event, enabled) => {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  const interactive = Boolean(enabled)
  overlayWindow.setFocusable(interactive)
  overlayWindow.setIgnoreMouseEvents(!interactive, { forward: !interactive })
  if (interactive) {
    overlayWindow.setAlwaysOnTop(true, TOPMOST_LEVEL, OVERLAY_RELATIVE_LEVEL)
    overlayWindow.show()
    overlayWindow.focus()
  } else {
    overlayWindow.setFocusable(false)
    showOverlayInactive()
    setTimeout(bringControlToFront, 60)
  }
})

ipcMain.handle('lottery:show', (_event, lotteryEvent) => {
  if (!overlayWindow || overlayWindow.isDestroyed() || !lotteryEvent?.id) return
  latestLotteryEvent = lotteryEvent
  overlayWindow.webContents.send('lottery:event', lotteryEvent)
})

ipcMain.handle('lottery:get-latest', () => latestLotteryEvent)

ipcMain.handle('window:minimize', (event) => {
  BrowserWindow.fromWebContents(event.sender)?.minimize()
})
ipcMain.handle('window:close', (event) => {
  const targetWindow = BrowserWindow.fromWebContents(event.sender)
  if (!targetWindow) return
  // Only the control panel closing ends the class. Every auxiliary view just
  // goes away — listing them individually meant each new window quit the whole
  // app until someone remembered to add it here.
  if (targetWindow !== mainWindow) {
    targetWindow.close()
    return
  }
  app.quit()
})
ipcMain.handle('window:open-session-report', (_event, sessionId, generate = false) => {
  requireUuid(sessionId)
  createReportWindow(sessionId, Boolean(generate))
})
ipcMain.handle('window:return-from-session-report', async (event) => {
  const targetWindow = BrowserWindow.fromWebContents(event.sender)
  if (!targetWindow || targetWindow !== reportWindow) return false

  reportWindow = null
  targetWindow.destroy()
  closeOverlayWindow()
  setPresenterTopmost(false)

  if (mainWindow && !mainWindow.isDestroyed()) {
    await loadAppRoute(mainWindow, '/presenter/new')
    mainWindow.show()
    mainWindow.moveTop()
    mainWindow.focus()
  }
  return true
})
ipcMain.handle('window:open-roster', (_event, sessionId) => {
  createRosterWindow(sessionId)
})
ipcMain.handle('window:open-join-display', (event, joinUrl) => {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !/^#\/presenter\/[a-f\d-]{36}(?:\?|$)/i.test(new URL(event.sender.getURL()).hash)) return
  const url = typeof joinUrl === 'string' && joinUrl.length <= 2048 ? URL.parse(joinUrl) : null
  if (!url || !['https:', 'http:'].includes(url.protocol)) throw new Error('加入場次網址不正確。')
  const search = new URLSearchParams({ url: url.href })
  createQuestionDetailWindow(`/join-display?${search}`, 'InterAct 加入場次', true)
})

ipcMain.handle('window:open-word-cloud', (_event, sessionId) => {
  requireUuid(sessionId)
  createWordCloudWindow(sessionId)
})
ipcMain.handle('window:open-custom-quiz-review', (_event, sessionId, questionId) => {
  requireUuid(sessionId)
  requireUuid(questionId, 'question')
  createQuestionDetailWindow(`/custom-quiz-review/${sessionId}/${questionId}`, 'InterAct 自訂測驗檢視')
})

ipcMain.handle('window:open-hotspot-review', (_event, sessionId, questionId) => {
  requireUuid(sessionId)
  requireUuid(questionId, 'question')
  createQuestionDetailWindow(`/hotspot-review/${sessionId}/${questionId}`, 'InterAct 圖上點選檢視')
})

ipcMain.handle('window:open-board-review', (_event, sessionId, questionId) => {
  requireUuid(sessionId)
  requireUuid(questionId, 'question')
  createQuestionDetailWindow(`/board-review/${sessionId}/${questionId}`, 'InterAct 討論板')
})

ipcMain.handle('window:open-submission-review', (_event, sessionId, questionId, responseId) => {
  requireUuid(sessionId)
  requireUuid(questionId, 'question')
  const selection = typeof responseId === 'string' && /^[0-9a-f-]{36}$/i.test(responseId) ? '?response=' + responseId : ''
  createQuestionDetailWindow(`/submission-review/${sessionId}/${questionId}${selection}`, 'InterAct 作答檢視')
})

ipcMain.handle('window:open-ordering-review', (_event, sessionId, questionId) => {
  requireUuid(sessionId)
  requireUuid(questionId, 'question')
  createQuestionDetailWindow(`/ordering-review/${sessionId}/${questionId}`, 'InterAct 排序題檢視')
})

ipcMain.handle('window:open-camera-poll', (_event, sessionId) => {
  if (!/^[a-f0-9-]{36}$/i.test(sessionId)) return
  createQuestionDetailWindow(`/camera-poll/${sessionId}`, 'InterAct 全班姿態回應')
})

ipcMain.handle('capture:list', () => listCaptureSources())

ipcMain.handle('capture:selection-content-bounds', () => {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Screen selection window is unavailable.')
  return mainWindow.getContentBounds()
})

ipcMain.handle('capture:start-selection', async () => {
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('InterAct presenter window is unavailable.')

  lastControlBounds = mainWindow.getBounds()
  const targetDisplay = displayForBounds(lastControlBounds)
  mainWindow.hide()
  overlayVisibilitySuppressed = true
  overlayWindow?.hide()
  try {
    await new Promise((resolve) => setTimeout(resolve, 160))

    const sources = await listCaptureSources(targetDisplay, ['screen'])
    writeDiagnostic({
      event: 'capture-sources-ready',
      platform: process.platform,
      permission: process.platform === 'darwin' ? systemPreferences.getMediaAccessStatus('screen') : 'granted',
      targetDisplayId: targetDisplay.id,
      targetWidth: targetDisplay.size.width,
      targetHeight: targetDisplay.size.height,
      targetScaleFactor: targetDisplay.scaleFactor,
      sources: sources.map((source) => ({
        id: source.id,
        displayId: source.displayId,
        name: source.name,
        width: source.width,
        height: source.height,
      })),
    })
    const captureSource = captureSourceForDisplay(sources, targetDisplay)
    if (!captureSource) throw new Error('找不到可截取的螢幕來源。')

    mainWindow.setBounds(targetDisplay.bounds)
    mainWindow.show()
    mainWindow.focus()
    return { ...captureSource, displayBounds: targetDisplay.bounds }
  } catch (error) {
    overlayVisibilitySuppressed = false
    setControlBounds(false)
    bringControlToFront(true)
    showOverlayInactive()
    throw error
  }
})

ipcMain.handle('capture:finish-selection', (_event, expanded = true) => {
  setControlBounds(Boolean(expanded))
  overlayVisibilitySuppressed = false
  bringControlToFront(true)
  showOverlayInactive()
  setTimeout(() => {
    showOverlayInactive()
    bringControlToFront(false)
  }, 120)
})

app.whenReady().then(() => {
  createWindow()

  for (const eventName of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(eventName, () => {
      // A screen that has just appeared, gone, or changed resolution can leave
      // the overlay sized for a layout that no longer exists.
      followControlDisplay()
      showOverlayInactive()
    })
  }

  app.on('activate', () => {
    if (quizReviewWindow && !quizReviewWindow.isDestroyed()) {
      if (quizReviewWindow.isMinimized()) quizReviewWindow.restore()
      quizReviewWindow.show()
      quizReviewWindow.focus()
    } else if (reportWindow && !reportWindow.isDestroyed()) {
      reportWindow.show()
      reportWindow.focus()
    } else if (mainWindow && !mainWindow.isDestroyed()) {
      bringControlToFront(true)
    } else {
      createWindow()
    }
  })
})

app.on('before-quit', () => {
  isQuitting = true
  stopOverlayKeepAlive()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
