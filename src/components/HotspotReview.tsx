import { useCallback, useEffect, useRef, useState } from 'react'
import { MousePointerClick, X } from 'lucide-react'
import { HotspotImage } from './HotspotImage'
import { getPresenterToken } from '../lib/presenterAuth'
import { parsePins, pinColor, pinLabel, type HotspotArea } from '../lib/hotspot'
import { createBatchedRefresh } from '../lib/realtimeSnapshot'
import { edgeFunctionErrorMessage } from '../lib/functionErrors'
import { requireSupabase } from '../lib/supabase'

type Scores = Array<{ participant_id: string; hits: number }>
type HotspotResult = {
  question: { id: string; title: string; prompt_text: string | null; max_pins: number | null; status?: string; hotspot_live?: boolean }
  answers: Array<{ participant_id: string; participant_name: string; answer_values: string[] | null }>
  imageUrl: string | null
  anonymousEnabled?: boolean
  scorecard?: { areas: HotspotArea[]; scores: Scores } | null
}

export function HotspotReview({ sessionId, questionId, anonymousEnabled, onClose }: {
  sessionId: string
  questionId: string
  anonymousEnabled: boolean
  onClose: () => void
}) {
  const [result, setResult] = useState<HotspotResult | null>(null)
  const [anonymous, setAnonymous] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const [areas, setAreas] = useState<HotspotArea[]>([])
  const [redraw, setRedraw] = useState<number | null>(null)
  const [preview, setPreview] = useState<Scores | null>(null)

  const request = useCallback(async (action: string, requestedAreas?: HotspotArea[]) => {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新開啟檢視。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action, sessionId, presenterToken, questionId, areas: requestedAreas },
    })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, '無法更新圖上點選。'))
    if (!data) throw new Error('無法更新圖上點選。')
    return data
  }, [questionId, sessionId])

  const refreshResult = useRef<(() => void) | null>(null)

  const load = useCallback(async () => {
    try {
      setResult((await request('get_hotspot_result')) as HotspotResult)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [request])

  useEffect(() => {
    const supabase = requireSupabase()
    const refresh = createBatchedRefresh(load, 100, 350)
    refreshResult.current = refresh.request
    const channel = supabase.channel(`hotspot:${questionId}`)
      .on('broadcast', { event: 'refresh' }, refresh.request)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'questions', filter: `id=eq.${questionId}` }, refresh.request)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'answers', filter: `question_id=eq.${questionId}` }, refresh.request)
      .subscribe(status => { if (status === 'SUBSCRIBED') refresh.request() })
    refresh.request()
    // A disconnected room can still catch up; a connected room refreshes on
    // the broadcast, including when the last pin is removed.
    const timer = window.setInterval(refresh.request, 15_000)
    window.addEventListener('online', refresh.request)
    return () => {
      refreshResult.current = null
      refresh.stop()
      window.clearInterval(timer)
      window.removeEventListener('online', refresh.request)
      void supabase.removeChannel(channel)
    }
  }, [load, questionId])

  const sessionAnonymous = anonymousEnabled || Boolean(result?.anonymousEnabled)
  const hiddenNames = sessionAnonymous || anonymous
  const answers = result?.answers || []
  const pins = answers.flatMap((entry, index) => parsePins(entry.answer_values).map(point => ({
    ...point,
    label: pinLabel(entry.participant_name, hiddenNames, index),
    color: pinColor(entry.participant_id),
  })))
  const locked = result?.question.status === 'stopped'
  const live = Boolean(result?.question.hotspot_live)
  const limit = result?.question.max_pins || 1
  const saved = result?.scorecard
  const visibleAreas = saved?.areas || areas
  const scores = saved?.scores || preview
  const hitsByStudent = new Map(scores?.map(row => [row.participant_id, row.hits]))
  const editable = live && locked && !saved && !busy

  function changeAreas(next: HotspotArea[], replace: number | null = null) {
    setPreview(null)
    setAreas(next)
    setRedraw(replace)
  }

  async function run(action: 'stop_question' | 'preview_hotspot_score' | 'confirm_hotspot_score') {
    setBusy(true)
    setActionError('')
    try {
      const data = await request(action, action === 'stop_question' ? undefined : areas)
      if (action === 'preview_hotspot_score') setPreview(data.scores)
      else refreshResult.current?.()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '無法更新圖上點選。')
      refreshResult.current?.()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <header>
        <div>
          <p className="eyebrow"><MousePointerClick size={17} />圖上點選</p>
          <h2>{result?.question.prompt_text || result?.question.title || '圖上點選'}</h2>
        </div>
        <label className="show-answers-toggle">
          <input checked={hiddenNames} disabled={sessionAnonymous} type="checkbox" onChange={event => setAnonymous(event.target.checked)} />
          匿名顯示
        </label>
        <button aria-label="關閉檢視" className="icon-button" title="關閉檢視" type="button" onClick={onClose}>
          <X size={24} />
        </button>
      </header>
      <div className="hotspot-review-tools">
        {loadFailed && <div role="alert" className="error">無法載入圖上點選。 <button type="button" onClick={() => refreshResult.current?.()}>重試</button></div>}
        {actionError && <p role="alert" className="error">{actionError}</p>}
        {!result && !loadFailed && <p className="muted">正在載入截圖與作答…</p>}
        {result && <p className="muted">{`${live && !locked ? '即時作答' : '已作答'} ${answers.length} 人 · 共 ${pins.length} 個圖釘`}</p>}
        {live && result?.question.status === 'active' && <button disabled={busy} type="button" onClick={() => void run('stop_question')}>鎖定圖釘</button>}
        {live && locked && (
          <>
            <p>{saved ? '計分已確認' : `在圖上拖曳框出正解區域（${visibleAreas.length}/${limit}），每命中一區得 2 分，計入總分。`}</p>
            {!saved && (
              <>
                <button disabled={busy || !areas.length || redraw !== null} type="button" onClick={() => void run('preview_hotspot_score')}>預覽計分</button>
                {preview && <button disabled={busy} type="button" onClick={() => void run('confirm_hotspot_score')}>確認計分</button>}
              </>
            )}
          </>
        )}
      </div>
      {result && (
        <div className="hotspot-review-body">
          {result.imageUrl ? (
            <div className="hotspot-review-stage">
              <HotspotImage
                alt="學生點選結果"
                imageUrl={result.imageUrl}
                pins={pins}
                areas={visibleAreas}
                onDrawArea={editable && (areas.length < limit || redraw !== null) ? area => changeAreas(
                  redraw === null ? [...areas, area] : areas.map((previous, index) => index === redraw ? area : previous),
                ) : undefined}
              />
            </div>
          ) : <p className="muted">找不到這一題的截圖。</p>}
          {(visibleAreas.length > 0 || scores) && (
            <aside className="hotspot-review-scores">
              {visibleAreas.length > 0 && (
                <ol aria-label="正解區域">
                  {visibleAreas.map((_, index) => (
                    <li key={index}>
                      <span>{`區域 ${index + 1}`}</span>
                      {!saved && <>
                        <button aria-pressed={redraw === index} disabled={!editable} type="button" onClick={() => changeAreas(areas, redraw === index ? null : index)}>重畫</button>
                        <button disabled={!editable} type="button" onClick={() => changeAreas(areas.filter((_, at) => at !== index))}>移除</button>
                      </>}
                    </li>
                  ))}
                </ol>
              )}
              {scores && <>
                <h3>{saved ? '計分結果' : '預覽計分'}</h3>
                <ul aria-label={saved ? '計分結果' : '預覽計分'}>
                  {answers.map((answer, index) => (
                    <li key={answer.participant_id}>
                      <span>{hiddenNames ? `學員 ${index + 1}` : answer.participant_name}</span>
                      <strong>{2 * (hitsByStudent.get(answer.participant_id) || 0)} 分</strong>
                    </li>
                  ))}
                </ul>
              </>}
            </aside>
          )}
        </div>
      )}
    </>
  )
}
