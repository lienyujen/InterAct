const { createHash } = require('node:crypto')
const { spawn } = require('node:child_process')
const { createWriteStream } = require('node:fs')
const fs = require('node:fs/promises')
const path = require('node:path')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { setTimeout: delay } = require('node:timers/promises')

const repository = 'lienyujen/InterAct'
const versionPattern = /^v?(\d+)\.(\d+)\.(\d+)$/

function compareVersions(left, right) {
  const a = left.match(versionPattern).slice(1).map(Number)
  const b = right.match(versionPattern).slice(1).map(Number)
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

function selectRelease(releases, current, assetName) {
  if (!versionPattern.test(current)) throw new Error('無法辨識目前的程式版本。')
  let selected = null
  for (const release of releases) {
    if (release.draft || release.prerelease || !versionPattern.test(release.tag_name)) continue
    if (compareVersions(release.tag_name, current) <= 0) continue
    if (selected && compareVersions(release.tag_name, selected.version) <= 0) continue
    const asset = release.assets?.find((entry) => entry.name === assetName && entry.state === 'uploaded')
    if (!asset) continue
    const url = `https://github.com/${repository}/releases/download/${release.tag_name}/${assetName}`
    if (asset.browser_download_url !== url) continue
    selected = { version: release.tag_name.replace(/^v/, ''), assetName, size: asset.size, digest: asset.digest, url }
  }
  if (selected && (!/^sha256:[a-f0-9]{64}$/i.test(selected.digest) || !Number.isSafeInteger(selected.size) || selected.size <= 0)) {
    throw new Error('GitHub 上的下載檔缺少驗證資料，請稍後再試。')
  }
  return selected
}

async function downloadRelease(release, filename, fetchAsset = fetch) {
  const response = await fetchAsset(release.url, { signal: AbortSignal.timeout(10 * 60_000) })
  if (!response.ok || !response.body) throw new Error(`無法下載新版（HTTP ${response.status}）。`)
  const hash = createHash('sha256')
  let bytes = 0
  await pipeline(response.body, new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > release.size) return callback(new Error('下載檔大小與 GitHub 公布的資料不符。'))
      hash.update(chunk)
      callback(null, chunk)
    },
  }), createWriteStream(filename, { flags: 'wx' }))
  if (bytes !== release.size || `sha256:${hash.digest('hex')}` !== release.digest.toLowerCase()) {
    throw new Error('下載檔驗證失敗，請重新下載。')
  }
}

async function prepareWindowsUpdate(directory, archive, executable, helperExit) {
  const script = await fs.readFile(path.join(__dirname, 'installWindowsUpdate.ps1'), 'utf8')
  await fs.writeFile(path.join(directory, 'job.json'), JSON.stringify({ archive, executable, pid: process.pid }), 'utf8')
  await fs.writeFile(path.join(directory, 'installWindowsUpdate.ps1'), script, 'utf8')
  const system = process.env.SystemRoot || 'C:\\Windows'
  // Detach the launcher so the helper can outlive Electron. Windows PowerShell
  // 5.1 exits without executing commands when detached directly.
  const launcher = path.join(system, 'System32', 'cmd.exe')
  const bootstrap = "& ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path (Get-Location).ProviderPath 'installWindowsUpdate.ps1'))))"
  const encoded = Buffer.from(bootstrap, 'utf16le').toString('base64')
  const command = `""%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${encoded}"`
  const child = spawn(launcher, ['/d', '/s', '/c', command], {
    cwd: directory, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
  })
  let stopped = false
  let failedToStart = false
  child.on('error', () => { stopped = true; failedToStart = true })
  child.on('exit', () => { stopped = true; helperExit() })
  child.unref()
  const expires = Date.now() + 120_000
  try {
    while (Date.now() < expires && !stopped) {
      if (await fs.access(path.join(directory, 'ready')).then(() => true, () => false)) return
      await delay(300)
    }
    await fs.writeFile(path.join(directory, 'cancel'), '')
    const reason = await fs.readFile(path.join(directory, 'error.txt'), 'utf8').catch(() => '')
    if (reason.trim()) throw new Error(reason.trim())
    if (failedToStart) throw new Error('無法啟動 Windows 更新程式。')
    throw new Error(stopped ? 'Windows 更新程式提前結束，請再試一次。' : '準備 Windows 更新逾時，請再試一次。')
  } catch (error) {
    if (!stopped) child.kill()
    throw error
  }
}

function registerDesktopUpdates({ app, ipcMain, shell, assetPrefix, portable, fromHome }) {
  const version = app.getVersion()
  const extension = process.platform === 'win32' ? 'zip' : process.platform === 'darwin' ? 'dmg' : ''
  const name = assetPrefix
  const supported = Boolean(app.isPackaged && name && extension && !portable)
  let selected = null
  let busy = false

  ipcMain.on('update:info', (event) => { event.returnValue = { version, supported } })
  ipcMain.handle('update:check', async (event) => {
    if (!supported || !fromHome(event) || busy) throw new Error('目前無法檢查桌面版更新。')
    selected = null
    const response = await fetch(`https://api.github.com/repos/${repository}/releases?per_page=100`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `InterAct/${version}` },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`無法向 GitHub 檢查更新（HTTP ${response.status}）。`)
    selected = selectRelease(await response.json(), version, `${name}.${extension}`)
    return selected && { version: selected.version, size: selected.size, assetName: selected.assetName }
  })

  ipcMain.handle('update:install', async (event, requestedVersion) => {
    if (!fromHome(event) || !selected || selected.version !== requestedVersion || busy) throw new Error('請先在首頁檢查更新。')
    const release = selected
    busy = true
    let directory
    let handoff = false
    try {
      directory = await fs.mkdtemp(path.join(app.getPath('temp'), 'interact-update-'))
      const filename = path.join(directory, release.assetName)
      await downloadRelease(release, filename)
      if (!fromHome(event)) throw new Error('請回到首頁再安裝更新。')
      if (extension === 'dmg') {
        const error = await shell.openPath(filename)
        if (error) throw new Error(error)
        // macOS keeps the image mounted after the app exits.
        handoff = true
        return { opened: true }
      }
      const executable = await fs.realpath(process.execPath)
      await prepareWindowsUpdate(directory, filename, executable, () => { busy = false })
      if (!fromHome(event)) {
        await fs.writeFile(path.join(directory, 'cancel'), '')
        handoff = true
        throw new Error('請回到首頁再安裝更新。')
      }
      await fs.writeFile(path.join(directory, 'install'), '')
      handoff = true
      setImmediate(() => app.quit())
      return { opened: false }
    } finally {
      if (!handoff) {
        busy = false
        if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {})
      } else if (extension === 'dmg') busy = false
    }
  })
}

async function fetchBackendRevision(ref, key, fetchProject = fetch) {
  if (!/^[a-z0-9]{20}$/.test(ref) || !/^sb_publishable_[A-Za-z0-9_-]{8,}$/.test(key)) {
    throw new Error('請先確認目前的 Supabase 專案與公開金鑰。')
  }
  const origin = `https://${ref}.supabase.co`
  const options = { headers: { apikey: key }, redirect: 'error', signal: AbortSignal.timeout(12_000) }
  // Supabase's gateway can omit CORS headers when the function doesn't exist.
  const response = await fetchProject(`${origin}/functions/v1/backend-update-status`, options)
  const data = await response.json().catch(() => null)
  if (response.status === 404 && (response.headers.get('sb-error-code') || data?.code) === 'NOT_FOUND') {
    // Legacy projects have no marker. Check the InterAct-specific schema with
    // the public key before offering to deploy anything to that project.
    const fingerprint = await fetchProject(`${origin}/rest/v1/questions?select=camera_result,sentence_mode&limit=0`, options)
    if (!fingerprint.ok) throw new Error('無法辨識這個 InterAct 專案。請在系統設定確認後端。')
    return 0
  }
  if (!response.ok) throw new Error(`無法檢查課堂功能版本（HTTP ${response.status}）。`)
  if (data?.product !== 'InterAct' || !Number.isSafeInteger(data.revision) || data.revision < 1) {
    throw new Error('這個專案沒有回傳有效的 InterAct 後端版本。')
  }
  return data.revision
}

module.exports = { registerDesktopUpdates, selectRelease, downloadRelease, fetchBackendRevision }
