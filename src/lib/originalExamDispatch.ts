import { requireSupabase } from './supabase'
import { edgeFunctionErrorMessage } from './functionErrors'
import { originalExamNeedsAnswer } from '../../supabase/functions/_shared/original-exam-draft'
import type { OriginalExamPreview } from './originalExamParser'

export async function examAction(body: Record<string, unknown>) {
  const { data, error } = await requireSupabase().functions.invoke('presenter-action', { body })
  if (error) {
    const message = await edgeFunctionErrorMessage(error, '原卷操作失敗，請確認課堂後端已更新。')
    if (/不支援的講者操作/.test(message)) {
      throw new Error('此場次的 Supabase 後端尚未支援照原卷出題。請在 InterAct 的「檢查更新」更新課堂後端，再重試。')
    }
    throw new Error(message)
  }
  return data
}

export async function previewOriginalExam(sessionId: string, presenterToken: string, fileId: string, answerFile: File | null) {
  const credentials = { sessionId, presenterToken, fileId }
  const { url } = await examAction({ ...credentials, action: 'get_original_exam_pdf' })
  const response = await fetch(url)
  if (!response.ok) throw new Error('無法讀取考卷 PDF。')
  const { readOriginalExamPdf } = await import('./originalExamPdf')
  const [pdf, answerPdf] = await Promise.all([response.arrayBuffer(), answerFile?.arrayBuffer()])
  const exam = await readOriginalExamPdf(pdf, fileId, answerPdf)
  const pending = exam.draft.items.flatMap((item, index) =>
    originalExamNeedsAnswer(item) || item.type === 'short_answer' || item.type === 'fill_blank' ? [index] : [])
  let incompleteSuggestions = false
  for (let offset = 0; offset < pending.length; offset += 20) {
    const indexes = pending.slice(offset, offset + 20)
    try {
      const { answers } = await examAction({
        ...credentials, action: 'suggest_original_exam_answers',
        items: indexes.map(index => exam.draft.items[index]),
        placements: indexes.map(index => {
          const { number, originalNumber, group } = exam.layout.items[index]
          return { number, originalNumber, passage: group === null ? '' : exam.layout.groups[group].text }
        }),
      })
      for (const index of indexes) {
        const item = exam.draft.items[index]
        const position = exam.layout.items[index]
        const suggestion = (answers || []).find((answer: { number: string }) => answer.number === position.number)
        if (!suggestion) { incompleteSuggestions = true; continue }
        position.handwriting = suggestion.handwriting === true
        if (originalExamNeedsAnswer(item) && suggestion.accepted_answers.length) {
          item.accepted_answers = suggestion.accepted_answers
          item.rubric = suggestion.rubric
          item.checkKey = true
        }
      }
    } catch { incompleteSuggestions = true }
  }
  return { ...exam, incompleteSuggestions }
}

export async function publishOriginalExam(sessionId: string, presenterToken: string, exam: OriginalExamPreview,
  answerSeconds: number | null, targetParticipantIds: string[] | undefined, collectOnly: boolean) {
  const { draft, layout } = exam
  const credentials = { sessionId, presenterToken, fileId: draft.sourceFileId, draftId: draft.id }
  const pages: typeof layout.pages = []
  const bucket = requireSupabase().storage.from('interact-screenshots')
  for (const page of layout.pages) {
    const prepared = await examAction({ ...credentials, action: 'prepare_original_exam_page', page: page.number })
    if (prepared.uploadToken) {
      const bytes = Uint8Array.from(atob(page.image.slice(page.image.indexOf(',') + 1)), char => char.charCodeAt(0))
      const blob = new Blob([bytes], { type: 'image/jpeg' })
      const { error } = await bucket.uploadToSignedUrl(prepared.storagePath, prepared.uploadToken, blob, { contentType: 'image/jpeg' })
      if (error) throw error
    }
    pages.push({ ...page, image: prepared.storagePath })
  }
  return examAction({
    ...credentials, action: 'publish_original_exam', title: draft.title,
    items: draft.items.map(item => ({ ...item, accepted_answers: item.accepted_answers.map(answer => answer.trim()).filter(Boolean) })),
    answerSeconds,
    targetParticipantIds, collectOnly, originalExam: { ...layout, pages },
  })
}
