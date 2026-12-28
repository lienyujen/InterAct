import type { ExamRegion, OriginalExam } from '../../supabase/functions/_shared/original-exam.ts'
import type { QuizPreview, QuizPreviewItem } from '../../supabase/functions/_shared/original-exam-draft.ts'
import type { Line } from './originalExamParser.ts'

export type VisualSlot = {
  label: string
  mode: 'numeric' | 'text' | 'choice' | 'checks' | 'handwriting'
  points: number
  options: string[]
  answers: string[]
  rubric: string
  reviewOnly?: boolean
}

export type VisualBlock = {
  id: string
  number: string
  section: string
  regions: ExamRegion[]
  slots: VisualSlot[]
  review?: string
}

type VisualLine = Line & { blanks?: number }
type VisualPage = { number: number; columns: VisualLine[][] }
type Section = { label: string; unit: number; total: number }
const sectionPattern = /^([一二三四五六七八九十]+)[、.]\s*(.+)/
const questionPattern = /^(?:\(\s*\)\s*)?(\d{1,2})[.、)](?:\s*(.*))$/
const answerHeader = /^(?:(?:參考|標準|正確)?答案(?:與解析|及評分說明|表|解析)?|answer key|solutions)\s*[:：]?$/i

export function mathNumberedPages(pages: VisualPage[]) {
  return pages.some(page => page.columns.some(column => column.some(line =>
    /數\s*學|计算题|計算題|應用題|看圖填填看/.test(line.text))))
}

export function blankSlot(points = 1): VisualSlot {
  return { label: '', mode: 'numeric', points, options: [], answers: [], rubric: '' }
}

export function visualOriginalBlocks(pages: VisualPage[], sideBySide: boolean) {
  const result: { block: VisualBlock; lines: VisualLine[]; section: Section }[] = []
  const excludedPages: number[] = []
  const visible = new Map<number, number>()
  let section: Section = { label: '', unit: 1, total: 0 }
  let current: typeof result[number] | undefined
  let key = false
  for (const page of pages) {
    const heading = page.columns.flat().find(line => answerHeader.test(line.text))
    if (key || heading) excludedPages.push(page.number)
    if (key || (heading && heading.y < .14)) { key = true; continue }
    const cutoff = heading ? heading.y - .018 : 1
    visible.set(page.number, cutoff)
    for (const [col, column] of page.columns.entries()) {
      const topSection = column.find(line => line.y < .14 && sectionPattern.test(line.text))
      const lines = column.filter(line => line.y >= (topSection?.y || .05) && line.y < Math.min(cutoff, .959))
      const x = sideBySide && col === 1 ? .508 : .045
      const width = (sideBySide && col === 0 ? .495 : .98) - x
      let start: number | undefined
      function closeRegion(at: number) {
        if (current && start !== undefined && at - start >= .006) current.block.regions.push({ page: page.number, x, width, y: start, height: at - start })
        start = undefined
      }
      for (const line of lines) {
        const heading = line.text.match(sectionPattern)
        const question = line.text.match(questionPattern)
        if (heading) {
          closeRegion(line.y - .023)
          current = undefined
          section = { label: heading[1], unit: Number(heading[2].match(/每(?:個答案|小題|題)\s*(\d+)\s*分/)?.[1]) || 1,
            total: Number(heading[2].match(/共\s*(\d+)\s*分/)?.[1]) || 0 }
        } else if (question) {
          closeRegion(line.y - .025)
          current = { block: { id: crypto.randomUUID(), number: question[1], section: section.label, regions: [], slots: [] }, lines: [line], section }
          result.push(current)
          start = Math.max(0, line.y - .026)
        } else if (current) {
          start ??= Math.max(0, line.y - .026)
          current.lines.push(line)
        }
      }
      closeRegion(Math.min(cutoff, .956))
    }
    if (heading) key = true
  }
  for (const { block, lines, section } of result) {
    const text = lines.map(line => line.text).join('\n')
    const first = text.replace(questionPattern, '$2').trim()
    if (lines.length === 1 && !first) {
      block.review = '原卷只有題號。請核對是否需要補題或刪除。'
      continue
    }
    const numberOptions = [...text.matchAll(/○\s*(\d+)\s*([^○\n]+)/g)].map(match => `(${match[1]}) ${match[2].trim()}`)
    const groups = lines.filter(line => /^□/.test(line.text)).map(line =>
      [...line.text.matchAll(/□\s*([^□]+)/g)].map(match => match[1].replace(/[ˇ✓。]+$/g, '').trim()).filter(Boolean))
      .filter(options => options.length > 1)
    const figureLabels = lines.find(line => /^(?:\(\s*\d+\s*\)\s*){3,}$/.test(line.text))
    const figureOptions = figureLabels?.text.match(/\(\s*\d+\s*\)/g) || []
    if (numberOptions.length >= 2) block.slots = [{ ...blankSlot(section.unit), mode: 'choice', options: numberOptions }]
    else if (groups.length) block.slots = groups.map((options, index) => ({
      ...blankSlot(section.unit), label: `(${index + 1})`, mode: 'choice', options,
    }))
    else if (figureOptions.length && lines.some(line => (line.blanks || 0) >= figureOptions.length)) {
      block.slots = [{ ...blankSlot(section.unit), mode: 'checks', options: figureOptions }]
    }
    else {
      const blanks = lines.reduce((count, line, index) => count + Math.max(0, (line.blanks ?? [...line.text.matchAll(/\(\s*\)/g)].length)
        - Number(index === 0 && /^\(\s*\)\s*\d/.test(line.text))), 0)
      const mode = /列式|寫出算式|畫出|作圖|畫圖|寫出.*過程/.test(text) ? 'handwriting' : 'numeric'
      block.slots = Array.from({ length: mode === 'handwriting' ? 1 : Math.max(1, Math.min(blanks, 25)) }, () => ({ ...blankSlot(section.unit), mode }))
    }
  }
  for (const sec of new Set(result.map(entry => entry.section))) {
    const entries = result.filter(entry => entry.section === sec && entry.block.slots.length)
    const checks = entries.flatMap(entry => entry.block.slots).filter(slot => slot.mode === 'checks')
    const detected = entries.flatMap(entry => entry.block.slots).reduce((sum, slot) => sum + slot.points, 0)
    if (checks.length === 1 && sec.total > detected) checks[0].points += sec.total - detected
    else if (sec.total > 0 && detected !== sec.total && entries.length) {
      entries[0].block.review = `本大題原卷標 ${sec.total} 分，辨識到 ${detected} 分。請核對空格與配分。`
    }
  }
  return { blocks: result.filter(entry => entry.block.regions.length).map(entry => entry.block), visible, excludedPages }
}

export function flattenVisualExam(blocks: VisualBlock[]) {
  const items: QuizPreviewItem[] = []
  const placements: OriginalExam['items'] = []
  blocks.forEach(block => block.slots.forEach((slot, index) => {
    const region = block.regions[0]
    if (!region) return
    const printed = [block.section, block.number].filter(Boolean).join('－')
    const name = block.slots.length > 1 ? slot.label || `第 ${index + 1} 格` : slot.label
    const choice = ['choice', 'checks'].includes(slot.mode)
    items.push({
      type: choice ? 'multiple_choice' : slot.mode === 'handwriting' || slot.mode === 'text' ? 'short_answer' : 'fill_blank',
      prompt_text: name.trim() || '依原卷作答', prompt_is_word: false, options: choice ? slot.options.map(option => option.trim()).filter(Boolean) : [],
      pair_prompts: [], allow_multiple: slot.mode === 'checks', points: slot.points, translations: {},
      accepted_answers: slot.answers.map(answer => answer.trim()).filter(Boolean), rubric: slot.rubric,
    })
    placements.push({ number: String(items.length), originalNumber: printed, group: null,
      page: region.page, x: region.x, y: region.y, labels: [],
      ...(index === 0 ? { regions: block.regions } : {}), numeric: slot.mode === 'numeric',
      workings: slot.mode === 'numeric' || slot.mode === 'text' ? true : undefined, handwriting: slot.mode === 'handwriting',
      ...(slot.mode === 'handwriting' && slot.reviewOnly ? { reviewOnly: true } : {}) })
  }))
  return { items, placements }
}

export function visualDraft(title: string, sourceFileId: string, blocks: VisualBlock[]): QuizPreview {
  return { id: crypto.randomUUID(), title, direction: '', requestedType: 'random', sourceFileId,
    graded: true, coaching: false, surveyDescription: null, items: flattenVisualExam(blocks).items }
}
