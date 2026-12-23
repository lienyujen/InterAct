import { useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { backendRevision, backendUpdatePlan } from '../../supabase/functions/_shared/backend-revision'
import { canDeployBackend, readBackendRevision, updateBackend } from '../lib/backendDeploy'
import { listManagedSessions } from '../lib/presenterSessions'
import { backendConfig } from '../lib/supabase'

type Check<T> = { status: 'checking' } | { status: 'ready'; value: T } | { status: 'error'; message: string }

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
}

function checked<T>(promise: Promise<T>, set: (result: Check<T>) => void) {
  return promise.then(
    (value) => set({ status: 'ready', value }),
    (error) => set({ status: 'error', message: errorMessage(error) }),
  )
}

async function requireClassEnded() {
  if (!backendConfig) return
  const sessions = await listManagedSessions()
  if (sessions.some((session) => session.status === 'active')) {
    throw new Error('請先在「管理場次」結束目前的課堂，再安裝更新。')
  }
}

export function AppUpdates() {
  const t = (text: string) => text
  const desktop = window.interactDesktop
  const [open, setOpen] = useState(false)
  const [release, setRelease] = useState<Check<InterActDesktopRelease | null>>({ status: 'checking' })
  const [backend, setBackend] = useState<Check<number>>({ status: 'checking' })
  const [busy, setBusy] = useState<'check' | 'desktop' | 'backend' | null>(null)
  const [authorizing, setAuthorizing] = useState(false)
  const [token, setToken] = useState('')
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  if (!desktop?.updateInfo) return null
  const { version, supported } = desktop.updateInfo
  const config = canDeployBackend ? backendConfig : null
  const available = release.status === 'ready' ? release.value : null
  const pendingBackend = backend.status === 'ready' && backend.value < backendRevision
    ? backendUpdatePlan(backend.value) : null

  async function check() {
    setOpen(true)
    if (busy) return
    setBusy('check')
    setFeedback(null)
    setAuthorizing(false)
    setToken('')
    setRelease({ status: 'checking' })
    setBackend({ status: 'checking' })
    await Promise.all([
      supported && desktop?.checkForUpdate ? checked(desktop.checkForUpdate(), setRelease) : null,
      config ? checked(readBackendRevision(config), setBackend) : null,
    ])
    setBusy(null)
  }

  function close() {
    if (busy === 'desktop' || busy === 'backend') return
    setToken('')
    setOpen(false)
    trigger.current?.focus()
  }

  async function install(value: InterActDesktopRelease) {
    if (!desktop?.installUpdate || busy) return
    setBusy('desktop')
    setFeedback(null)
    try {
      if (desktop.platform === 'win32') await requireClassEnded()
      const result = await desktop.installUpdate(value.version)
      if (result.opened) {
        setFeedback({ text: '已開啟安裝映像。請將新版 InterAct 拖到「應用程式」，取代舊版後重新開啟。' })
      } else {
        setFeedback({ text: '下載驗證完成。InterAct 將關閉、更新原資料夾，再重新開啟。' })
      }
    } catch (error) {
      setFeedback({ text: errorMessage(error), error: true })
    } finally {
      setBusy(null)
    }
  }

  async function deploy(event: FormEvent) {
    event.preventDefault()
    // A portal still bubbles through the React tree to the start-class form.
    event.stopPropagation()
    if (!config || !pendingBackend || !token.trim() || busy) return
    setBusy('backend')
    setFeedback(null)
    setProgress(null)
    try {
      await requireClassEnded()
      await updateBackend(config, token.trim(), (done, total) => setProgress({ done, total }))
      setBackend({ status: 'ready', value: backendRevision })
      setAuthorizing(false)
      setFeedback({ text: '課堂功能已更新。' })
    } catch (error) {
      setFeedback({ text: errorMessage(error), error: true })
    } finally {
      setToken('')
      setProgress(null)
      setBusy(null)
    }
  }

  return (
    <>
      <p className="app-update-version">
        <button className="link-button" type="button" onClick={() => void check()} ref={trigger}
          aria-label={`v${version} · ${t('檢查更新')}`}>v{version}</button>
      </p>
      {open && createPortal(
          <dialog className="modal app-update" aria-labelledby="app-update-title"
            ref={(element) => { if (element && !element.open) element.showModal() }}
            onCancel={(event) => { event.preventDefault(); close() }}>
            <h2 id="app-update-title">{t('檢查更新')}</h2>
            <section>
              <h3>{t('桌面程式')} · v{version}</h3>
              {!supported ? <p>{t('這個安裝版本請到 GitHub 下載更新。')} <a href="https://github.com/lienyujen/InterAct/releases" target="_blank" rel="noreferrer">GitHub Releases</a></p>
                : release.status === 'checking' ? <p role="status">{t('正在檢查桌面程式…')}</p>
                : release.status === 'error' ? <p role="alert" className="error">{t(release.message)}</p>
                : available ? <div>
                  <p>v{available.version} · {available.assetName} · {Math.ceil(available.size / 1024 ** 2)} MB</p>
                  <p className="muted">{t(desktop.platform === 'win32'
                    ? '下載完成後，InterAct 會關閉、覆蓋原資料夾的程式檔並重開。你的 .env 和 InterAct.config.json 會保留。'
                    : '下載完成後會開啟 DMG。請依畫面把新版拖到「應用程式」。')}</p>
                  <button type="button" disabled={Boolean(busy)} onClick={() => void install(available)}>
                    {t(busy === 'desktop' ? '正在下載及驗證…' : desktop.platform === 'win32' ? '下載並更新' : '下載並開啟 DMG')}
                  </button>
                </div> : <p role="status">{t('你是最新版')}</p>}
            </section>
            {config && <section>
              <h3>{t('課堂後端')}</h3>
              {backend.status === 'checking' && <p role="status">{t('正在檢查課堂功能…')}</p>}
              {backend.status === 'error' && <p className="error" role="alert">{t(backend.message)}</p>}
              {backend.status === 'ready' && !pendingBackend && <p>{t('課堂後端已是最新版')}</p>}
              {pendingBackend && <>
                <p>{pendingBackend.features.map(t).join(' · ')}</p>
                <p>{t('將更新目前使用的 Supabase 專案')}{' '}
                  <a href={`https://supabase.com/dashboard/project/${config.ref}`} target="_blank" rel="noreferrer"><code>{config.ref}</code></a>
                </p>
                {backend.status === 'ready' && backend.value === 0 && <p className="muted">{t('此專案尚未記錄更新版本。完成這次更新後，InterAct 會記住專案的課堂功能版本。')}</p>}
                {authorizing ? <form className="app-update-authorization" onSubmit={deploy}>
                  <ol>
                    <li><a href="https://supabase.com/dashboard/account/tokens" target="_blank" rel="noreferrer">{t('前往 Supabase 建立存取權杖')}</a>{t('，選擇上方的專案。')}</li>
                    <li>{t('授予 Edge Functions 寫入權限。')}{pendingBackend.schema && t('這次也需授予資料庫查詢權限。')}</li>
                    <li>{t('貼上權杖後按「更新課堂功能」。權杖僅供本次更新使用。')}</li>
                  </ol>
                  <p>{t('原有課堂、學生作答和 API 金鑰會保留。')}</p>
                  <label>{t('Supabase 存取權杖')}<input autoComplete="off" type="password" value={token}
                    onChange={(event) => setToken(event.target.value)} disabled={busy === 'backend'} /></label>
                  <button type="submit" disabled={Boolean(busy) || !token.trim()}>
                    {t(busy === 'backend' ? '正在更新課堂功能…' : '更新課堂功能')}
                  </button>
                  {progress && <p role="status"><progress value={progress.done} max={progress.total} /> {progress.done} / {progress.total}</p>}
                </form> : <button type="button" disabled={Boolean(busy)} onClick={() => { setFeedback(null); setAuthorizing(true) }}>{t('更新課堂功能')}</button>}
              </>}
            </section>}
            {feedback && <p className={feedback.error ? 'error' : 'success'} role={feedback.error ? 'alert' : 'status'}>{t(feedback.text)}</p>}
            <div className="modal-actions">
              <button className="ghost-button" type="button" disabled={Boolean(busy)} onClick={() => void check()}>{t('重新檢查')}</button>
              <button className="ghost-button" type="button" autoFocus disabled={busy === 'desktop' || busy === 'backend'} onClick={close}>{t('關閉')}</button>
            </div>
          </dialog>, document.body,
      )}
    </>
  )
}
