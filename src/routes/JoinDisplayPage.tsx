import { useEffect } from 'react'
import { Minimize2 } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { useSearchParams } from 'react-router-dom'

export function JoinDisplayPage() {
  const [params] = useSearchParams()
  const joinUrl = params.get('url') || ''
  const restore = () => { void window.interactDesktop?.close() }

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') void window.interactDesktop?.close()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <main className="join-display">
      <header className="join-display-heading">
        <h1>請掃qr code或輸入下方網址加入互動教室</h1>
        <button className="secondary" type="button" onClick={restore}>
          <Minimize2 size={18} aria-hidden="true" />
          還原
        </button>
      </header>
      <div className="join-display-code">
        {joinUrl && <QRCodeSVG marginSize={4} value={joinUrl} size={600} title="加入互動教室的 QR Code" />}
      </div>
      <p className="join-display-url">{joinUrl}</p>
    </main>
  )
}
