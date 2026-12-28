import { Fragment, useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { CheckCircle2, Clock3, RefreshCw, Send } from 'lucide-react'
import type { ParticipantLocale } from '../lib/participantI18n'
import { answerDeadline, formatSeconds, useSecondsLeft } from '../lib/questionTiming'
import { surveyOtherNeedsText, surveyOtherOption } from '../../supabase/functions/_shared/survey-options'
import type { ParticipantQuizData, Question } from '../types'
import { BoardDrawing } from './BoardDrawing'
import { MatchingBoard } from './MatchingBoard'
import { SortableList } from './SortableList'
import { OriginalExamMaterial } from './OriginalExamMaterial'

export type QuizSubmission = Array<{ itemId: string; answerText?: string; answerValues?: string[]; matrixValues?: string[]; imagePath?: string }>

type Props = {
  data: ParticipantQuizData
  question: Question
  busy: boolean
  locale: ParticipantLocale
  onRetry: () => Promise<void>
  onSubmit: (answers: QuizSubmission) => Promise<void>
  onUploadHandwriting?: (itemId: string, image: File) => Promise<string>
}

export function ParticipantCustomQuiz({ data, question, busy, locale, onRetry, onSubmit, onUploadHandwriting }: Props) {
  const [textAnswers, setTextAnswers] = useState<Record<string, string>>({})
  const [choiceAnswers, setChoiceAnswers] = useState<Record<string, string[]>>({})
  const [matrixAnswers, setMatrixAnswers] = useState<Record<string, string[]>>({})
  const [images, setImages] = useState<Record<string, string>>({})
  const [pendingDrawings, setPendingDrawings] = useState<Record<string, boolean>>({})
  const [openedWorkings, setOpenedWorkings] = useState<Record<string, boolean>>({})
  const [uploading, setUploading] = useState(false)
  const [imageError, setImageError] = useState('')
  const seconds = useSecondsLeft(question.status === 'active' ? answerDeadline(question) : null)
  const closed = question.status !== 'active' || seconds === 0
  const english = locale === 'en'
  const survey = data.quiz.graded === false
  const exam = data.quiz.original_exam
  const unsavedDrawing = Object.values(pendingDrawings).some(Boolean)
  const usesAiGrading = data.items.some(item => ['fill_blank', 'short_answer'].includes(item.type))

  useEffect(() => {
    setTextAnswers({})
    setChoiceAnswers({})
    setMatrixAnswers({})
    setImages({})
    setPendingDrawings({})
    setOpenedWorkings({})
    setImageError('')
  }, [data.quiz.id])

  const complete = useMemo(() => data.items.every(item => {
    if (exam) {
      const values = choiceAnswers[item.id] || []
      return item.type !== 'matching' || !values.some(Boolean) || values.every(Boolean)
    }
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
  }), [choiceAnswers, data.items, exam, matrixAnswers, survey, textAnswers])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!complete || busy || closed || uploading || unsavedDrawing) return
    await onSubmit(data.items.map(item => {
      if (survey && item.survey_details?.matrix_rows.length) return { itemId: item.id, matrixValues: matrixAnswers[item.id] }
      if (['multiple_choice', 'matching', 'ordering'].includes(item.type)) return { itemId: item.id, answerValues: choiceAnswers[item.id]?.filter(Boolean), answerText: textAnswers[item.id] }
      if (exam?.items[item.position - 1]?.handwriting) return { itemId: item.id, imagePath: images[item.id] }
      return { itemId: item.id, answerText: (textAnswers[item.id] || '').trim(), imagePath: images[item.id] }
    }))
  }

  function handwritingBoard(itemId: string) {
    if (closed || !onUploadHandwriting) return null
    const upload = onUploadHandwriting
    return <>
      {images[itemId] && <p>{english ? 'Image saved.' : '圖片已儲存。'}</p>}
      <BoardDrawing busy={busy || uploading} locale={locale} backgroundUrl={null}
        submitLabel={english ? 'Save this image' : '儲存圖片'}
        onPendingChange={pending => setPendingDrawings(current =>
          Boolean(current[itemId]) === pending ? current : { ...current, [itemId]: pending })}
        onSubmit={async file => {
          setUploading(true)
          setImageError('')
          try {
            const path = await upload(itemId, file)
            setImages(current => ({ ...current, [itemId]: path }))
          } catch (error) {
            setImageError(error instanceof Error ? error.message : (english ? 'Unable to save handwriting.' : '手寫答案儲存失敗。'))
            throw error
          } finally { setUploading(false) }
        }} />
    </>
  }

  if (data.attempt) {
    if (exam?.collectOnly) return <section className="panel participant-question participant-custom-quiz">
      <h2>{data.quiz.title}</h2>
      <p><CheckCircle2 size={17} /> {english ? 'Exam submitted for teacher review.' : '原卷已交卷，等待教師檢視。'}</p>
    </section>
    if (survey) {
      return <section className="panel participant-question participant-custom-quiz">
        <h2>{data.quiz.title}</h2>
        <p><CheckCircle2 size={17} /> {english ? 'Response submitted' : '已送出回覆'}</p>
      </section>
    }
    const graded = data.attempt.status === 'graded'
    const failed = data.attempt.status === 'failed'
    const preparingKey = failed && data.attempt.error_message?.includes('AI 參考答案尚未完成')
    return (
      <section className="panel participant-question participant-custom-quiz">
        <div className="quiz-status-heading">
          {graded ? <CheckCircle2 size={24} /> : failed ? <RefreshCw size={24} /> : <Clock3 size={24} />}
          <div>
            <h2>{data.quiz.title}</h2>
            <p>{graded ? (english ? 'Grading completed' : '評分完成') : preparingKey
              ? (english ? 'Submitted. Some answer keys are still being prepared.' : '已交卷，部分題目的 AI 參考答案仍在準備。')
              : failed ? (english ? 'Grading was interrupted' : '評分暫時失敗') : usesAiGrading ? (english ? 'Submitted. AI is grading in the background…' : '已送出，AI 正在背景評分…') : (english ? 'Submitted. Calculating the score…' : '已送出，正在計算分數…')}</p>
          </div>
          {graded && data.attempt.total_score !== null && <strong className="quiz-total-score">{data.attempt.total_score}/{data.attempt.max_score}</strong>}
        </div>
        {data.attempt.feedback && <p className="quiz-overall-feedback">{english ? data.attempt.feedback.en || data.attempt.feedback.zh_tw : data.attempt.feedback.zh_tw}</p>}
        {graded && data.items.map((item, index) => {
          const response = data.answers.find((answer) => answer.item_id === item.id)
          const translation = english ? item.translations?.en : undefined
          return (
            <article className="quiz-graded-item" key={item.id}>
              <div><strong>{exam?.items[index]?.originalNumber || exam?.items[index]?.number || index + 1}. {translation?.prompt_text || item.prompt_text}</strong>
                {!exam?.items[index]?.reviewOnly && <span>{response?.score ?? 0}/{item.points}</span>}</div>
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
      <p className="muted">{exam ? (english ? 'Hand in the completed exam once. Save handwriting before handing in.' : '原卷只可交卷一次。手寫題請先儲存畫板或照片，再交卷。') : survey ? (english ? 'Answer the required questions and submit once.' : '完成必填題後送出回覆。') : usesAiGrading
        ? (english ? 'Answer every question, then submit once. AI will grade written answers and provide feedback.' : '請完成所有題目後一次送出；填充與簡答題會由 AI 評分並提供回饋。')
        : (english ? 'Answer every question, then submit once. Multiple-choice questions are scored immediately from the answer key without AI.' : '請完成所有題目後一次送出；選擇題會直接依答案計分，不會呼叫 AI 評分。')}</p>
      {closed ? <p className="muted">{english ? 'Answering is closed.' : '已停止作答。'}</p> : seconds !== null && <p className="answer-countdown">{english ? 'Time left' : '剩餘'} {formatSeconds(seconds, locale)}</p>}
      {imageError && <p role="alert" className="error">{imageError}</p>}
      {exam?.items.some(item => item.regions?.length) && <details className="original-exam-preview">
        <summary>{english ? 'View full original pages' : '查看完整原卷頁面'}</summary>
        {exam.pages.map(page => <img key={page.number} src={page.image} alt={`PDF ${page.number}`} loading="lazy" />)}
      </details>}
      <form className="custom-quiz-form" onSubmit={submit}>
        {data.items.map((item, index) => {
          const translation = english && !exam ? item.translations?.en : undefined
          const printed = exam?.items[index]
          const visual = typeof printed?.numeric === 'boolean'
          const page = exam?.pages.find(entry => entry.number === printed?.page)
          const options = translation?.options?.length === item.options.length ? translation.options : item.options
          const details = survey ? item.survey_details : null
          const rows = details?.matrix_rows || []
          const other = survey && item.type === 'multiple_choice' && !rows.length ? surveyOtherOption(item.options, details?.other_option) : undefined
          return (
            <Fragment key={item.id}>
              {exam && <OriginalExamMaterial exam={exam} index={index} imageLabel={english ? 'Original exam page' : '原卷頁面'} />}
              {page && !visual && (index === 0 || exam?.items[index - 1]?.page !== page.number) && <details className="original-exam-preview">
                <summary>{english ? 'View original page' : '查看原卷第'} {page.number}{!english && ' 頁'}</summary>
                <img src={page.image} alt={`PDF ${page.number}`} loading="lazy" />
              </details>}
              {details?.section && <h3 className="survey-section">{details.section}</h3>}
              <fieldset disabled={closed} className="custom-quiz-item">
              <legend>
                {(!survey || !/^Q\s*\d+/i.test(item.prompt_text)) && <span>{visual ? printed?.originalNumber : printed?.number || index + 1}</span>}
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
              ) : printed?.handwriting && onUploadHandwriting ? (
                <>
                  <p>{english ? 'Write on the canvas or use the camera button.' : '在畫板上寫算式或作圖，也可用相機拍攝手寫答案。'}</p>
                  {handwritingBoard(item.id)}
                </>
              ) : item.type === 'ordering' ? (
                <>
                  <SortableList disabled={closed || busy} values={choiceAnswers[item.id] || item.options}
                    onReorder={values => setChoiceAnswers(current => ({ ...current, [item.id]: values }))} />
                  {!closed && !choiceAnswers[item.id] && <button className="ghost-button" type="button"
                    onClick={() => setChoiceAnswers(current => ({ ...current, [item.id]: item.options }))}>
                    {english ? 'Use the current order' : '使用目前順序'}
                  </button>}
                </>
              ) : item.type === 'matching' ? (
                <MatchingBoard disabled={closed || busy} prompts={printed?.pairPrompts || []} choices={item.options}
                  onChange={values => setChoiceAnswers(current => current[item.id]?.join('\n') === values.join('\n') ? current : { ...current, [item.id]: values })} />
              ) : item.type === 'fill_blank' ? (
                <input inputMode={printed?.numeric ? 'decimal' : undefined} value={textAnswers[item.id] || ''} onChange={(event) => setTextAnswers((current) => ({ ...current, [item.id]: event.target.value }))} placeholder={english ? 'Enter your answer' : '請輸入答案'} />
              ) : (
                <textarea maxLength={4000} value={textAnswers[item.id] || ''} onChange={(event) => setTextAnswers((current) => ({ ...current, [item.id]: event.target.value }))} placeholder={english ? 'Write your answer' : '請輸入簡答內容'} />
              )}
              {printed?.workings && !closed && onUploadHandwriting && <details className="exam-optional-workings" onToggle={event => {
                if (event.currentTarget.open) setOpenedWorkings(current => current[item.id] ? current : { ...current, [item.id]: true })
              }}>
                <summary>{english ? 'Attach your work (optional)' : '附上算式（選填）'}{images[item.id] && ' ✓'}</summary>
                {openedWorkings[item.id] && handwritingBoard(item.id)}
              </details>}
              </fieldset>
            </Fragment>
          )
        })}
        {unsavedDrawing && <p className="muted">{english ? 'Save each handwritten answer before submitting the exam.' : '請先儲存手寫作答，再送出整份考卷。'}</p>}
        <button disabled={!complete || busy || closed || uploading || unsavedDrawing} type="submit"><Send size={18} />{busy ? (english ? 'Submitting…' : '送出中…') : (english ? 'Submit answers' : '送出答案')}</button>
      </form>
    </section>
  )
}
