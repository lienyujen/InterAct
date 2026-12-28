import { requireSupabase } from './supabase'
import { edgeFunctionErrorMessage } from './functionErrors'
import { originalExamNeedsAnswer } from '../../supabase/functions/_shared/original-exam-draft'
import type { OriginalExamPreview } from './originalExamParser'
import { flattenVisualExam } from './visualOriginalExam'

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
  const { url, visualSupported } = await examAction({ ...credentials, action: 'get_original_exam_pdf' })
  const response = await fetch(url)
  if (!response.ok) throw new Error('無法讀取考卷 PDF。')
  const { readOriginalExamPdf } = await import('./originalExamPdf')
  const [pdf, answerPdf] = await Promise.all([response.arrayBuffer(), answerFile?.arrayBuffer()])
  const exam = await readOriginalExamPdf(pdf, fileId, answerPdf)
  if (exam.visualBlocks && visualSupported !== true) {
    return { ...exam, incompleteSuggestions: true, visualBackendPending: true }
  }
  const visualSlots = exam.visualBlocks?.flatMap(block => block.slots.map((slot, index) => ({ block, slot, index })))
  const pending = exam.draft.items.flatMap((item, index) =>
    originalExamNeedsAnswer(item) || item.type === 'short_answer' || item.type === 'fill_blank' ? [index] : [])
  let incompleteSuggestions = Boolean(exam.visualBlocks && answerFile && !exam.visualAnswerKey)
  for (let offset = 0; offset < pending.length; offset += 20) {
    const indexes = pending.slice(offset, offset + 20)
    try {
      const { answers } = await examAction({
        ...credentials, action: 'suggest_original_exam_answers',
        answerKeyText: exam.visualAnswerKey || undefined,
        items: indexes.map(index => exam.draft.items[index]),
        placements: indexes.map(index => {
          const { number, originalNumber, group } = exam.layout.items[index]
          const visual = visualSlots?.[index]
          return { number, originalNumber: visual ? visual.block.number : originalNumber,
            passage: group === null ? '' : exam.layout.groups[group].text,
            ...(visual ? { visual: { section: visual.block.section, regions: visual.block.regions,
              slot: visual.index + 1, slots: visual.block.slots.length } } : {}),
          }
        }),
      })
      for (const index of indexes) {
        const item = exam.draft.items[index]
        const position = exam.layout.items[index]
        const suggestion = (answers || []).find((answer: { number: string }) => answer.number === position.number)
        if (!suggestion) { incompleteSuggestions = true; continue }
        const visual = visualSlots?.[index]
        if (!visual) position.handwriting = suggestion.handwriting === true
        if (visual && suggestion.slot_count !== visual.block.slots.length) {
          visual.block.review ||= suggestion.slot_count > 0
            ? `AI 建議有 ${suggestion.slot_count} 個作答格，請對照原卷確認。` : 'AI 無法確認作答格，請對照原卷。'
          incompleteSuggestions = true
          continue
        }
        if (originalExamNeedsAnswer(item) && !originalExamNeedsAnswer({
          type: item.type, accepted_answers: suggestion.accepted_answers, rubric: suggestion.rubric,
        })) {
          item.accepted_answers = suggestion.accepted_answers
          item.rubric = suggestion.rubric
          item.checkKey = true
          if (visual) {
            visual.slot.answers = suggestion.accepted_answers
            visual.slot.rubric = suggestion.rubric
            if (visual.slot.mode === 'numeric' && suggestion.rubric &&
              (suggestion.answer_kind === 'text' || (suggestion.answer_kind === 'handwriting' && suggestion.handwriting))) {
              visual.slot.mode = suggestion.answer_kind
            }
          }
        }
        if (originalExamNeedsAnswer(item)) incompleteSuggestions = true
      }
    } catch { incompleteSuggestions = true }
  }
  if (exam.visualBlocks) {
    const flattened = flattenVisualExam(exam.visualBlocks)
    exam.draft.items = flattened.items
    exam.layout.items = flattened.placements
  }
  return { ...exam, incompleteSuggestions }
}

export async function publishOriginalExam(sessionId: string, presenterToken: string, exam: OriginalExamPreview,
  answerSeconds: number | null, targetParticipantIds: string[] | undefined, collectOnly: boolean) {
  const { draft, layout } = exam
  const credentials = { sessionId, presenterToken, fileId: draft.sourceFileId, draftId: draft.id }
  if (exam.visualBlocks) {
    const { visualSupported } = await examAction({ ...credentials, action: 'get_original_exam_pdf' })
    if (visualSupported !== true) throw new Error('原卷預覽已完成。派送雙欄數學卷前，請在 InterAct 的「檢查更新」更新課堂後端，並使用新版學生端。')
  }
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
