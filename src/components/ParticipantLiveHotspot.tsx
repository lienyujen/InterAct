import { useEffect, useRef, useState } from 'react'
import { HotspotImage } from './HotspotImage'
import { parsePins, serialisePins, type HotspotPoint } from '../lib/hotspot'
import { participantText, type ParticipantLocale } from '../lib/participantI18n'
import { requireSupabase } from '../lib/supabase'

type Props = {
  active: boolean
  paused: boolean
  archivedPins?: string[] | null
  imageUrl: string
  limit: number
  locale: ParticipantLocale
  sessionId: string
  questionId: string
  participantId: string
  participantToken: string
}

export function ParticipantLiveHotspot({ active, paused, archivedPins, imageUrl, limit, locale, sessionId, questionId, participantId, participantToken }: Props) {
  const [pins, setPins] = useState<HotspotPoint[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadingAttempt, setLoadingAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const pending = useRef<HotspotPoint[] | null>(null)
  const saved = useRef<HotspotPoint[]>([])
  const current = useRef<HotspotPoint[]>([])
  const sending = useRef(false)
  const credentials = { sessionId, questionId, participantId, participantToken }

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setFailed(false)
      const { data, error } = await requireSupabase().functions.invoke('participant-action', {
        body: { action: 'get_hotspot_pins', sessionId, questionId, participantId, participantToken },
      })
      if (cancelled) return
      if (error) { setFailed(true); return }
      const restored = parsePins(data?.pins)
      saved.current = restored
      current.current = restored
      setPins(restored)
      setLoaded(true)
    }
    void load().catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [sessionId, questionId, participantId, participantToken, loadingAttempt])

  useEffect(() => {
    if (!paused) return
    pending.current = null
    current.current = saved.current
    setPins(saved.current)
    setFailed(false)
  }, [paused])

  // Save the most recent positions immediately. A second gesture during that
  // request can queue a follow-up without an old response undoing a newer edit.
  async function sync() {
    if (sending.current) return
    sending.current = true
    setFailed(false)
    setSyncing(true)
    try {
      while (pending.current) {
        const next = pending.current
        pending.current = null
        const { data, error } = await requireSupabase().functions.invoke('participant-action', {
          body: { action: 'save_hotspot_pins', ...credentials, pins: serialisePins(next) },
        }).catch(error => ({ data: null, error }))
        if (error || typeof data?.accepted !== 'boolean') {
          pending.current ??= next
          setFailed(true)
          break
        }
        if (!data.accepted) {
          pending.current = null
          current.current = saved.current
          setPins(saved.current)
          break
        }
        saved.current = next
        if (!pending.current) {
          current.current = next
          setPins(next)
        }
      }
    } finally {
      sending.current = false
      setSyncing(false)
    }
  }

  const editable = active && loaded && !paused
  const visiblePins = archivedPins ? parsePins(archivedPins) : pins
  const update = (next: HotspotPoint[]) => {
    current.current = next
    pending.current = next
    setPins(next)
    void sync()
  }

  return (
    <div className="participant-hotspot">
      <HotspotImage
        alt={participantText(locale, 'imageAlt')}
        imageUrl={imageUrl}
        pins={visiblePins.map((pin, index) => ({ ...pin, label: String(index + 1), own: true }))}
        onPlace={editable ? point => {
          if (current.current.length < limit) update([...current.current, point])
        } : undefined}
        onMove={editable ? (index, point) => update(current.current.map((pin, at) => at === index ? point : pin)) : undefined}
        onRemove={editable ? index => update(current.current.filter((_, at) => at !== index)) : undefined}
      />
      <div className="participant-hotspot-actions">
        <div aria-live="polite">
          {editable && <p className="muted">{participantText(locale, 'pinsLiveInstructions').replace('{n}', String(limit))}</p>}
          <span className={failed ? 'error' : 'muted'}>
            {participantText(locale, !active || paused ? 'pinsLocked' : failed ? 'pinsSyncFailed' : syncing || !loaded ? 'pinsSyncing' : 'pinsLive')}
          </span>
        </div>
        {failed && (editable || !loaded) && <button type="button" onClick={() => {
          if (loaded) { void sync(); return }
          setFailed(false)
          setLoadingAttempt(attempt => attempt + 1)
        }}>{participantText(locale, 'pinsRetry')}</button>}
      </div>
    </div>
  )
}
