import { useEffect, useState } from 'react'
import { downloadCsv } from '../lib/csv'
import { edgeFunctionErrorMessage } from '../lib/functionErrors'
import { getPresenterToken } from '../lib/presenterAuth'
import { requireSupabase } from '../lib/supabase'
import type { Answer, Question, WrittenGrade } from '../types'

const gradeLabels = { pending: '評分中', failed: '待覆核', graded: 'AI 已評分', reviewed: '教師已覆核' }

export function WrittenQuestionResults({ answers, anonymousEnabled, question }: {
  answers: Answer[]
  anonymousEnabled: boolean
  question: Question
}) {
  const [grades, setGrades] = useState<Record<string, WrittenGrade>>({})
  const [loadError, setLoadError] = useState(false)
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [loading, setLoading] = useState(true)
  const { id: questionId, session_id: sessionId } = question
  const answerCount = answers.length

  useEffect(() => {
    let disposed = false
    let timer = 0
    if (!answerCount) return
    async function load() {
      if (disposed) return
      if (navigator.onLine === false || document.visibilityState === 'hidden') {
        timer = window.setTimeout(load, 4_000)
        return
      }
      try {
        const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
          timeout: 8_000,
          body: { action: 'get_written_grades', sessionId, presenterToken: getPresenterToken(sessionId), questionId },
        })
        if (disposed) return
        if (error || !Array.isArray(data?.grades)) throw error || new Error('Missing written grades')
        const next = data.grades as WrittenGrade[]
        setGrades(Object.fromEntries(next.map((grade) => [grade.answer_id, grade])))
        setLoading(next.length < answerCount)
        setLoadError(false)
        if (next.length < answerCount || next.some((grade) => grade.status === 'pending')) timer = window.setTimeout(load, 3_000)
      } catch {
        if (disposed) return
        setLoadError(true)
        timer = window.setTimeout(load, 8_000)
      }
    }
    void load()
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [answerCount, questionId, refresh, sessionId])

  async function updateGrade(answerId: string, score?: number) {
    setBusy(true)
    setActionError('')
    try {
      const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
        body: {
          action: score === undefined ? 'retry_written_grade' : 'review_written_grade',
          sessionId, presenterToken: getPresenterToken(sessionId), questionId, answerId, score,
        },
      })
      if (error) throw error
      setGrades((current) => ({ ...current, [answerId]: data.grade as WrittenGrade }))
      setRefresh((value) => value + 1)
    } catch (error) {
      setActionError(await edgeFunctionErrorMessage(error, '無法更新評分。'))
    } finally {
      setBusy(false)
    }
  }

  const nameFor = (answer: Answer, index: number) => anonymousEnabled ? `匿名回答 ${index + 1}` : answer.participant_name

  function exportGrades() {
    downloadCsv('InterAct-問答評分.csv', answers.map((answer, index) => ({
      學員: nameFor(answer, index),
      題目: question.prompt_text || question.title,
      輪次: answer.round,
      答案: answer.answer_text,
      分數: grades[answer.id]?.score,
      回饋: grades[answer.id]?.feedback,
      評分狀態: grades[answer.id] ? gradeLabels[grades[answer.id].status] : '',
    })))
  }

  return (
    <>
      {!!answerCount && <button disabled={loading || loadError || answers.some((answer) => !grades[answer.id])} onClick={exportGrades} type="button">匯出問答評分 CSV</button>}
      {loadError && <p className="muted" role="status">正在重新取得評分…</p>}
      {actionError && <p className="error" role="alert">{actionError}</p>}
      <div className="answer-list">
        {answers.map((answer, index) => {
          const grade = grades[answer.id]
          return (
            <article className="answer-item" key={answer.id}>
              <strong>{nameFor(answer, index)}</strong>
              <p>{answer.answer_text}</p>
              <p className="muted">{grade ? gradeLabels[grade.status] : '載入評分中'}{grade?.score != null ? ` · ${grade.score}/100` : ''}</p>
              {grade?.feedback && <p>{grade.feedback}</p>}
              {grade?.status === 'failed' && <button disabled={busy} onClick={() => void updateGrade(answer.id)} type="button">重新評分</button>}
              {grade && grade.status !== 'pending' && (
                <form onSubmit={(event) => {
                  event.preventDefault()
                  const value = new FormData(event.currentTarget).get('score')
                  if (typeof value === 'string' && value.trim()) void updateGrade(answer.id, Number(value))
                }}>
                  <label>
                    覆核分數
                    <input defaultValue={grade.score ?? ''} key={grade.score} min={0} max={100} name="score" required step="0.01" type="number" />
                  </label>
                  <button disabled={busy} type="submit">儲存分數</button>
                </form>
              )}
            </article>
          )
        })}
      </div>
    </>
  )
}
