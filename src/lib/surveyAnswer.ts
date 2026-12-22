import type { QuizItem, QuizItemAnswer } from '../types'

export function surveyAnswerLines(item: QuizItem, answer: QuizItemAnswer) {
  const rows = item.survey_details?.matrix_rows || []
  if (!rows.length) return []
  return rows.flatMap((row, index) => answer.answer_values?.[index] ? [`${row}：${answer.answer_values[index]}`] : [])
}
