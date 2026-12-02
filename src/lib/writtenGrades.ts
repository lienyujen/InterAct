import type { WrittenGrade } from '../types'

export const writtenGradeLabels: Record<WrittenGrade['status'], string> = {
  pending: '評分中',
  failed: '待覆核',
  graded: 'AI 已評分',
  reviewed: '教師已覆核',
}
