import { assessWrittenAnswer } from './question-items.ts'
import { getAdminClient } from './supabase.ts'

type Db = ReturnType<typeof getAdminClient>

export const writtenGradeColumns = 'answer_id,status,score,feedback,feedback_en,updated_at'
const gradingTimeoutMs = 180_000

export function writtenGradeStatus<T extends { status: string; updated_at: string }>(grade: T): T {
  return grade.status === 'pending' && Date.now() - Date.parse(grade.updated_at) > gradingTimeoutMs
    ? { ...grade, status: 'failed' }
    : grade
}

export async function claimWrittenGradeRetry(db: Db, answerId: string) {
  const { data, error } = await db.from('written_answer_grades')
    .update({ status: 'pending', score: null, feedback: '', feedback_en: '', updated_at: new Date().toISOString() })
    .eq('answer_id', answerId)
    .or(`status.eq.failed,and(status.eq.pending,updated_at.lt.${new Date(Date.now() - gradingTimeoutMs).toISOString()})`)
    .select(writtenGradeColumns).maybeSingle()
  if (error) throw error
  return data
}

export async function gradeWrittenAnswer(db: Db, answerId: string, claim?: string) {
  let version = claim
  let result: Awaited<ReturnType<typeof assessWrittenAnswer>> = null
  try {
    if (!version) {
      const { data, error } = await db.from('written_answer_grades').select('updated_at')
        .eq('answer_id', answerId).eq('status', 'pending').single()
      if (error) throw error
      version = data.updated_at
    }
    const { data: answer, error: answerError } = await db.from('answers')
      .select('session_id,question_id,answer_text').eq('id', answerId).single()
    if (answerError) throw answerError
    const [{ data: question, error: questionError }, { data: key, error: keyError }] = await Promise.all([
      db.from('questions').select('prompt_text,screenshot_id').eq('id', answer.question_id).single(),
      db.from('written_question_keys').select('rubric,reference_answer').eq('question_id', answer.question_id).single(),
    ])
    if (questionError || keyError) throw questionError || keyError
    const { data: screenshot, error: screenshotError } = await db.from('screenshots').select('public_url')
      .eq('id', question!.screenshot_id).eq('session_id', answer.session_id).single()
    if (screenshotError) throw screenshotError
    result = await assessWrittenAnswer(screenshot.public_url, {
      question: question!.prompt_text, rubric: key!.rubric,
      reference_answer: key!.reference_answer, student_answer: answer.answer_text,
    })
  } catch (error) {
    console.error('Written assessment failed', error instanceof Error ? error.name : 'database error')
  }
  if (!version) return
  const { error } = await db.from('written_answer_grades')
    .update({
      status: result ? 'graded' : 'failed', score: result?.score ?? null,
      feedback: result?.feedback ?? '', feedback_en: result?.feedback_en ?? '', updated_at: new Date().toISOString(),
    })
    .eq('answer_id', answerId).eq('status', 'pending').eq('updated_at', version)
  if (error) console.error('Written assessment result could not be saved', error.code)
}
