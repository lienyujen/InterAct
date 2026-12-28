export type ExamFigure = { x: number; y: number; width: number; height: number; group?: number; beforeItem?: number }
export type ExamRegion = Omit<ExamFigure, 'group' | 'beforeItem'> & { page: number }

export function originalExamPoints(index: number, count: number) {
  const cents = Math.floor(10_000 / count)
  return (cents + Number(index < 10_000 % count)) / 100
}

export type OriginalExam = {
  collectOnly?: boolean
  groups: { title: string; text: string; beforeItem?: number }[]
  pages: { number: number; image: string; height: number; width: number; figures?: ExamFigure[] }[]
  items: { number: string; originalNumber: string; group: number | null; page: number; x: number; y: number; labels: string[]; translation?: boolean; alternateOrder?: boolean; handwriting?: boolean; pairPrompts?: string[]; numeric?: boolean; workings?: boolean; reviewOnly?: boolean; regions?: ExamRegion[] }[]
}

export function validExamRegion(region: ExamRegion) {
  return !!region && [region.x, region.y, region.width, region.height].every(Number.isFinite)
    && region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0
    && region.x + region.width <= 1.000001 && region.y + region.height <= 1.000001
}

export function validateOriginalExam(value: unknown, itemCount: number): OriginalExam | null {
  if (!value || typeof value !== 'object') return null
  const exam = value as OriginalExam
  if (!Array.isArray(exam.pages) || !exam.pages.length || exam.pages.length > 30 ||
    !Array.isArray(exam.groups) || exam.groups.length > 100 ||
    !Array.isArray(exam.items) || exam.items.length !== itemCount) return null
  const validIndex = (value: number, length: number) => Number.isInteger(value) && value >= 0 && value < length
  if (exam.groups.some(group => !group || typeof group.title !== 'string' || group.title.length > 300
    || typeof group.text !== 'string' || group.text.length > 20000
    || (group.beforeItem !== undefined && !validIndex(group.beforeItem, itemCount)))) return null
  if (exam.pages.some((page, index) => !page || !Number.isInteger(page.number) || page.number < 1 || page.number > 100
    || (index > 0 && exam.pages[index - 1].number >= page.number) ||
    typeof page.image !== 'string' || page.image.length > 500 ||
    !Number.isFinite(page.width) || !Number.isFinite(page.height) || page.width <= 0 || page.height <= 0 ||
    (page.figures !== undefined && (!Array.isArray(page.figures) || page.figures.length > 40 || page.figures.some(figure =>
      !figure || ![figure.x, figure.y, figure.width, figure.height].every(Number.isFinite) ||
      figure.x < 0 || figure.y < 0 || figure.width <= 0 || figure.height <= 0 ||
      (figure.group !== undefined && !validIndex(figure.group, exam.groups.length)) ||
      (figure.beforeItem !== undefined && !validIndex(figure.beforeItem, itemCount)) ||
      figure.x + figure.width > 1.000001 || figure.y + figure.height > 1.000001))))) return null
  if (exam.items.some(item => !item || typeof item.number !== 'string' || !item.number || item.number.length > 16
    || typeof item.originalNumber !== 'string' || item.originalNumber.length > 24
    || (item.translation !== undefined && typeof item.translation !== 'boolean')
    || (item.alternateOrder !== undefined && typeof item.alternateOrder !== 'boolean')
    || (item.handwriting !== undefined && typeof item.handwriting !== 'boolean')
    || (item.numeric !== undefined && typeof item.numeric !== 'boolean')
    || (item.workings !== undefined && (typeof item.workings !== 'boolean' || item.handwriting))
    || (item.reviewOnly !== undefined && (typeof item.reviewOnly !== 'boolean' || !item.handwriting))
    || (item.regions !== undefined && (!Array.isArray(item.regions) || item.regions.length > 12 ||
      item.regions.some(region => !validExamRegion(region) || !exam.pages.some(page => page.number === region.page))))
    || (item.pairPrompts !== undefined && (!Array.isArray(item.pairPrompts) || item.pairPrompts.length > 30
      || item.pairPrompts.some(text => typeof text !== 'string' || !text.trim() || text.length > 2000)))
    || (item.group !== null && (!Number.isInteger(item.group) || item.group < 0 || item.group >= exam.groups.length))
    || !exam.pages.some(page => page.number === item.page)
    || !Number.isFinite(item.x) || item.x < 0 || item.x > 1 || !Number.isFinite(item.y) || item.y < 0 || item.y > 1
    || !Array.isArray(item.labels) || item.labels.length > 30 ||
    item.labels.some(label => typeof label !== 'string' || !label || label.length > 12))) return null
  if (new Set(exam.items.map(item => item.number)).size !== itemCount) return null
  return exam
}
