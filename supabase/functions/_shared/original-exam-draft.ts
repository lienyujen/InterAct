export const examItemTypes = ['multiple_choice', 'fill_blank', 'short_answer', 'ordering', 'matching'] as const
export type ExamItemType = typeof examItemTypes[number]

export type QuizPreviewItem = {
  type: ExamItemType
  prompt_text: string
  options: string[]
  pair_prompts: string[]
  points: number
  allow_multiple?: boolean
  prompt_is_word: boolean
  translations: Record<string, never>
  accepted_answers: string[]
  rubric: string
  checkKey?: boolean
}

export type QuizPreview = {
  id: string
  title: string
  direction: string
  requestedType: 'random'
  sourceFileId: string
  graded: boolean
  coaching: boolean
  surveyDescription: null
  items: QuizPreviewItem[]
}

export function originalExamNeedsAnswer(item: Pick<QuizPreviewItem, 'type' | 'accepted_answers' | 'rubric'>) {
  return item.type === 'short_answer' ? !item.rubric.trim() : !item.accepted_answers.length
}

export function validOriginalExamItems(value: unknown): value is QuizPreviewItem[] {
  const strings = (value: unknown, max: number) => Array.isArray(value) && value.length <= 30
    && value.every(text => typeof text === 'string' && text.trim() && text.length <= max)
  return Array.isArray(value) && value.length > 0 && value.length <= 100 && value.every(item => {
    if (!item || !examItemTypes.includes(item.type) || typeof item.prompt_text !== 'string' ||
        !item.prompt_text.trim() || item.prompt_text.length > 12000 || !strings(item.options, 2000) ||
        !strings(item.pair_prompts, 2000) || !strings(item.accepted_answers, 2000) ||
        typeof item.rubric !== 'string' || item.rubric.length > 4000 ||
        !Number.isFinite(item.points) || item.points <= 0 || item.points > 10000) return false
    if (!['multiple_choice', 'matching', 'ordering'].includes(item.type)) return !item.options.length && !item.pair_prompts.length
    return item.options.length >= 2 && new Set(item.options).size === item.options.length &&
      item.accepted_answers.every((answer: string) => item.options.includes(answer)) &&
      new Set(item.accepted_answers).size === item.accepted_answers.length &&
      (item.type === 'matching' ? item.pair_prompts.length === item.options.length : !item.pair_prompts.length) &&
      (!item.accepted_answers.length || (item.type === 'multiple_choice'
        ? item.allow_multiple === true || item.accepted_answers.length === 1
        : item.accepted_answers.length === item.options.length))
  })
}
