const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('interactDesktop', {
  isDesktop: true,
  platform: process.platform,
  updateInfo: ipcRenderer.sendSync('update:info'),
  checkForUpdate: () => ipcRenderer.invoke('update:check'),
  installUpdate: (version) => ipcRenderer.invoke('update:install', version),
  readBackendRevision: (ref, key) => ipcRenderer.invoke('update:backend-revision', ref, key),
  getPortableBackendConfig: () => ipcRenderer.sendSync('config:read-portable'),
  savePortableBackendConfig: (config) => ipcRenderer.sendSync('config:write-portable', config),
  enterPresenterMode: (sessionId) => ipcRenderer.invoke('window:presenter-mode', sessionId),
  setPresenterExpanded: (expanded, settingsOpen = false, interactiveOpen = false) => ipcRenderer.invoke('window:set-expanded', expanded, settingsOpen, interactiveOpen),
  setLotteryInteraction: (enabled) => ipcRenderer.invoke('lottery:set-interactive', enabled),
  showLottery: (event) => ipcRenderer.invoke('lottery:show', event),
  getLatestLottery: () => ipcRenderer.invoke('lottery:get-latest'),
  onLottery: (callback) => {
    const listener = (_event, payload) => callback(payload)
    ipcRenderer.on('lottery:event', listener)
    return () => ipcRenderer.removeListener('lottery:event', listener)
  },
  openSessionReport: (sessionId, generate = false) => ipcRenderer.invoke('window:open-session-report', sessionId, generate),
  returnFromSessionReport: () => ipcRenderer.invoke('window:return-from-session-report'),
  openWordCloud: (sessionId) => ipcRenderer.invoke('window:open-word-cloud', sessionId),
  openRoster: (sessionId) => ipcRenderer.invoke('window:open-roster', sessionId),
  openJoinDisplay: (joinUrl) => ipcRenderer.invoke('window:open-join-display', joinUrl),
  openCustomQuizReview: (sessionId, questionId) => ipcRenderer.invoke('window:open-custom-quiz-review', sessionId, questionId),
  openHotspotReview: (sessionId, questionId) => ipcRenderer.invoke('window:open-hotspot-review', sessionId, questionId),
  openBoardReview: (sessionId, questionId) => ipcRenderer.invoke('window:open-board-review', sessionId, questionId),
  openSubmissionReview: (sessionId, questionId, responseId) => ipcRenderer.invoke('window:open-submission-review', sessionId, questionId, responseId),
  openOrderingReview: (sessionId, questionId) => ipcRenderer.invoke('window:open-ordering-review', sessionId, questionId),
  openCameraPoll: (sessionId) => ipcRenderer.invoke('window:open-camera-poll', sessionId),
  minimize: () => ipcRenderer.invoke('window:minimize'),
  close: () => ipcRenderer.invoke('window:close'),
  listCaptureSources: () => ipcRenderer.invoke('capture:list'),
  startCaptureSelection: () => ipcRenderer.invoke('capture:start-selection'),
  selectionContentBounds: () => ipcRenderer.invoke('capture:selection-content-bounds'),
  finishCaptureSelection: (expanded) => ipcRenderer.invoke('capture:finish-selection', expanded),
  logDiagnostic: (details) => ipcRenderer.invoke('diagnostics:write', details),
  supabaseManagement: (request) => ipcRenderer.invoke('supabase:management', request),
})
