import { useEffect, useState } from 'react'
import { requireSupabase } from '../lib/supabase'
import type { ParticipantLocale } from '../lib/participantI18n'
import type { Answer, WrittenGrade } from '../types'

export function ParticipantWrittenGrade({ answer, locale }: { answer: Answer; locale: ParticipantLocale }) {
  const [grade, setGrade] = useState<WrittenGrade | null>(null)
  const [readError, setReadError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const english = locale === 'en'
  const { id: answerId, session_id: sessionId, participant_id: participantId } = answer

  useEffect(() => {
    const participantToken = localStorage.getItem(`interact_participant_token_${sessionId}`)
    if (!participantToken) { setReadError(true); return }
    let disposed = false
    let timer = 0
    async function load() {
      if (disposed) return
      if (navigator.onLine === false || document.visibilityState === 'hidden') {
        timer = window.setTimeout(load, 4_000)
        return
      }
      try {
        const { data, error } = await requireSupabase().functions.invoke('participant-action', {
          timeout: 8_000,
          body: { action: 'get_written_grade', sessionId, participantId, participantToken, answerId },
        })
        if (disposed) return
        if (error || !data?.grade) throw error || new Error('Missing written grade')
        const next = data.grade as WrittenGrade
        setGrade(next)
        setReadError(false)
        if (next.status === 'pending') timer = window.setTimeout(load, 2_000 + Math.random() * 1_000)
      } catch {
        if (disposed) return
        setReadError(true)
        timer = window.setTimeout(load, 8_000)
      }
    }
    void load()
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [answerId, participantId, refresh, sessionId])

  const visibleGrade = grade?.answer_id === answerId ? grade : null
  return (
    <div className="participant-review" aria-live="polite">
      {visibleGrade?.score != null && (
        <>
          <strong>{visibleGrade.status === 'reviewed' ? (english ? 'Teacher-reviewed score' : '教師覆核分數') : (english ? 'AI score' : 'AI 評分')} {visibleGrade.score}/100</strong>
          <p>{english ? visibleGrade.feedback_en || visibleGrade.feedback : visibleGrade.feedback}</p>
        </>
      )}
      {visibleGrade?.status === 'failed' && <p className="muted">{english ? 'Awaiting teacher review.' : '待教師覆核。'}</p>}
      {(!visibleGrade || visibleGrade.status === 'pending') && (
        <p className="muted">{readError
          ? (english ? 'Reconnecting to retrieve your score…' : '正在重新取得評分…')
          : (english ? 'AI is grading your answer…' : 'AI 正在批改你的答案…')}</p>
      )}
      {visibleGrade && visibleGrade.status !== 'pending' && (
        <button type="button" onClick={() => { setRefresh((value) => value + 1) }}>{english ? 'Refresh score' : '更新評分'}</button>
      )}
    </div>
  )
}
