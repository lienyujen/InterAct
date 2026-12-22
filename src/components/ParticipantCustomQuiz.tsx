import { Fragment, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { CheckCircle2, Clock3, RefreshCw, Send } from 'lucide-react'
import type { ParticipantLocale } from '../lib/participantI18n'
import { answerDeadline, formatSeconds, useSecondsLeft } from '../lib/questionTiming'
import { surveyOtherNeedsText, surveyOtherOption } from '../../supabase/functions/_shared/survey-options'
import type { ParticipantQuizData, Question } from '../types'

export type QuizSubmission = Array<{ itemId: string; answerText?: string; answerValues?: string[]; matrixValues?: string[] }>

type Props = {
  data: ParticipantQuizData
  question: Question
  busy: boolean
  locale: ParticipantLocale
  onRetry: () => Promise<void>
  onSubmit: (answers: QuizSubmission) => Promise<void>
}

export function ParticipantCustomQuiz({ data, question, busy, locale, onRetry, onSubmit }: Props) {
  const [textAnswers, setTextAnswers] = useState<Record<string, string>>({})
  const [choiceAnswers, setChoiceAnswers] = useState<Record<string, string[]>>({})
  const [matrixAnswers, setMatrixAnswers] = useState<Record<string, string[]>>({})
  const seconds = useSecondsLeft(question.status === 'active' ? answerDeadline(question) : null)
  const closed = question.status !== 'active' || seconds === 0
  const english = locale === 'en'
  const survey = data.quiz.graded === false
  const usesAiGrading = data.items.some((item) => item.type !== 'multiple_choice')

  useEffect(() => {
    setTextAnswers({})
    setChoiceAnswers({})
    setMatrixAnswers({})
  }, [data.quiz.id])

  const complete = useMemo(() => data.items.every(item => {
    const details = survey ? item.survey_details : null
    const rows = details?.matrix_rows || []
    if (rows.length) {
      const selections = matrixAnswers[item.id] || []
      if (details?.required === false && !selections.some(Boolean)) return true
      return rows.every((_, index) => Boolean(selections[index]))
    }
    const other = survey && item.type === 'multiple_choice' ? surveyOtherOption(item.options, details?.other_option) : undefined
    if (other && surveyOtherNeedsText(other) && choiceAnswers[item.id]?.includes(other) && !textAnswers[item.id]?.trim()) return false
    return details?.required === false || (item.type === 'multiple_choice'
      ? Boolean(choiceAnswers[item.id]?.length)
      : Boolean(textAnswers[item.id]?.trim()))
  }), [choiceAnswers, data.items, matrixAnswers, survey, textAnswers])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!complete || busy || closed) return
    await onSubmit(data.items.map(item => {
      if (survey && item.survey_details?.matrix_rows.length) return { itemId: item.id, matrixValues: matrixAnswers[item.id] }
      if (item.type === 'multiple_choice') return { itemId: item.id, answerValues: choiceAnswers[item.id], answerText: textAnswers[item.id] }
      return { itemId: item.id, answerText: (textAnswers[item.id] || '').trim() }
    }))
  }

  if (data.attempt) {
    if (survey) {
      return <section className="panel participant-question participant-custom-quiz">
        <h2>{data.quiz.title}</h2>
        <p><CheckCircle2 size={17} /> {english ? 'Response submitted' : '已送出回覆'}</p>
      </section>
    }
    const graded = data.attempt.status === 'graded'
    const failed = data.attempt.status === 'failed'
    return (
      <section className="panel participant-question participant-custom-quiz">
        <div className="quiz-status-heading">
          {graded ? <CheckCircle2 size={24} /> : failed ? <RefreshCw size={24} /> : <Clock3 size={24} />}
          <div>
            <h2>{data.quiz.title}</h2>
            <p>{graded ? (english ? 'Grading completed' : '評分完成') : failed ? (english ? 'Grading was interrupted' : '評分暫時失敗') : usesAiGrading ? (english ? 'Submitted. AI is grading in the background…' : '已送出，AI 正在背景評分…') : (english ? 'Submitted. Calculating the score…' : '已送出，正在計算分數…')}</p>
          </div>
          {graded && <strong className="quiz-total-score">{data.attempt.total_score}/{data.attempt.max_score}</strong>}
        </div>
        {data.attempt.feedback && <p className="quiz-overall-feedback">{english ? data.attempt.feedback.en || data.attempt.feedback.zh_tw : data.attempt.feedback.zh_tw}</p>}
        {graded && data.items.map((item, index) => {
          const response = data.answers.find((answer) => answer.item_id === item.id)
          const translation = english ? item.translations?.en : undefined
          return (
            <article className="quiz-graded-item" key={item.id}>
              <div><strong>{index + 1}. {translation?.prompt_text || item.prompt_text}</strong><span>{response?.score ?? 0}/{item.points}</span></div>
              <p>{english ? response?.feedback?.en || response?.feedback?.zh_tw : response?.feedback?.zh_tw}</p>
            </article>
          )
        })}
        {failed && <button disabled={busy} type="button" onClick={() => void onRetry()}><RefreshCw size={18} />{english ? 'Retry grading' : '重新評分'}</button>}
      </section>
    )
  }

  return (
    <section className="panel participant-question participant-custom-quiz">
      <h2>{data.quiz.title}</h2>
      {survey && data.quiz.survey_description && <p className="survey-description">{data.quiz.survey_description}</p>}
      <p className="muted">{survey ? (english ? 'Answer the required questions and submit once.' : '完成必填題後送出回覆。') : usesAiGrading
        ? (english ? 'Answer every question, then submit once. AI will grade written answers and provide feedback.' : '請完成所有題目後一次送出；填充與簡答題會由 AI 評分並提供回饋。')
        : (english ? 'Answer every question, then submit once. Multiple-choice questions are scored immediately from the answer key without AI.' : '請完成所有題目後一次送出；選擇題會直接依答案計分，不會呼叫 AI 評分。')}</p>
      {closed ? <p className="muted">{english ? 'Answering is closed.' : '已停止作答。'}</p> : seconds !== null && <p className="answer-countdown">{english ? 'Time left' : '剩餘'} {formatSeconds(seconds, locale)}</p>}
      <form className="custom-quiz-form" onSubmit={submit}>
        {data.items.map((item, index) => {
          const translation = english ? item.translations?.en : undefined
          const options = translation?.options?.length === item.options.length ? translation.options : item.options
          const details = survey ? item.survey_details : null
          const rows = details?.matrix_rows || []
          const other = survey && item.type === 'multiple_choice' && !rows.length ? surveyOtherOption(item.options, details?.other_option) : undefined
          return (
            <Fragment key={item.id}>
              {details?.section && <h3 className="survey-section">{details.section}</h3>}
              <fieldset disabled={closed} className="custom-quiz-item">
              <legend>
                {(!survey || !/^Q\s*\d+/i.test(item.prompt_text)) && <span>{index + 1}</span>}
                {translation?.prompt_text || item.prompt_text}
                {survey ? <small>{details?.required === false ? (english ? 'Optional' : '選填') : (english ? 'Required' : '必填')}</small>
                  : <small>{item.points} {english ? 'pts' : '分'}</small>}
              </legend>
              {rows.length > 0 ? (
                <div className="survey-matrix">
                  <table>
                    <thead><tr><td />{options.map(option => <th scope="col" key={option}>{option}</th>)}</tr></thead>
                    <tbody>{rows.map((row, rowIndex) => (
                      <tr key={row}>
                        <th scope="row">{row}</th>
                        {item.options.map((option, optionIndex) => (
                          <td key={option}>
                            <label>
                              <input type="radio" name={item.id + '-' + rowIndex}
                                aria-label={row + ' · ' + options[optionIndex]}
                                checked={matrixAnswers[item.id]?.[rowIndex] === option}
                                onChange={() => setMatrixAnswers(current => {
                                  const selections = [...(current[item.id] || Array<string>(rows.length).fill(''))]
                                  selections[rowIndex] = option
                                  return { ...current, [item.id]: selections }
                                })} />
                            </label>
                          </td>
                        ))}
                      </tr>
                    ))}</tbody>
                  </table>
                </div>
              ) : item.type === 'multiple_choice' ? (
                <div className="quiz-choice-list">
                  {item.options.map((option, optionIndex) => {
                    const selected = choiceAnswers[item.id] || []
                    const checked = selected.includes(option)
                    const isOther = option === other
                    function changeChoice() {
                      const next = item.allow_multiple
                        ? checked ? selected.filter(value => value !== option) : [...selected, option]
                        : [option]
                      setChoiceAnswers(current => ({ ...current, [item.id]: next }))
                      if (other && !next.includes(other)) setTextAnswers(current => ({ ...current, [item.id]: '' }))
                    }
                    return (
                      <div className={`quiz-choice-option${checked ? ' selected' : ''}${isOther ? ' has-other' : ''}`} key={option}>
                        <label>
                          <input checked={checked} name={item.id} type={item.allow_multiple ? 'checkbox' : 'radio'} value={option}
                            onChange={changeChoice} />
                          <span>{options[optionIndex]}</span>
                        </label>
                        {isOther && <input className="quiz-other-input" type="text" value={textAnswers[item.id] || ''} maxLength={4000}
                          aria-label={english ? 'Please specify other' : '請說明其他'}
                          placeholder={english ? 'Please specify' : '請說明'}
                          onChange={event => {
                            const value = event.target.value
                            setTextAnswers(current => ({ ...current, [item.id]: value }))
                            if (value.trim() && !checked) changeChoice()
                          }} />}
                      </div>
                    )
                  })}
                </div>
              ) : item.type === 'fill_blank' ? (
                <input value={textAnswers[item.id] || ''} onChange={(event) => setTextAnswers((current) => ({ ...current, [item.id]: event.target.value }))} placeholder={english ? 'Enter your answer' : '請輸入答案'} />
              ) : (
                <textarea maxLength={4000} value={textAnswers[item.id] || ''} onChange={(event) => setTextAnswers((current) => ({ ...current, [item.id]: event.target.value }))} placeholder={english ? 'Write your answer' : '請輸入簡答內容'} />
              )}
              </fieldset>
            </Fragment>
          )
        })}
        <button disabled={!complete || busy || closed} type="submit"><Send size={18} />{busy ? (english ? 'Submitting…' : '送出中…') : (english ? 'Submit answers' : '送出答案')}</button>
      </form>
    </section>
  )
}
