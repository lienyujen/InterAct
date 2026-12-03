import type { Participant } from '../types'

export type ClassroomGroups = Record<string, string[]>

const storageKey = (sessionId: string, mode: 'manual' | 'random') => `interact:groups:${sessionId}:${mode}`

export function readClassroomGroups(sessionId: string, mode: 'manual' | 'random'): ClassroomGroups {
  try {
    const groups = JSON.parse(localStorage.getItem(storageKey(sessionId, mode)) || '{}')
    return Object.fromEntries(Object.entries(groups).filter((entry): entry is [string, string[]] =>
      Array.isArray(entry[1]) && entry[1].every(id => typeof id === 'string')))
  } catch {
    return {}
  }
}

export function saveClassroomGroups(sessionId: string, mode: 'manual' | 'random', groups: ClassroomGroups) {
  localStorage.setItem(storageKey(sessionId, mode), JSON.stringify(groups))
}

export function splitClassroomRandomly(participants: Pick<Participant, 'id'>[], count: number, random = Math.random): ClassroomGroups {
  if (!Number.isInteger(count) || count < 1 || count > participants.length) return {}
  const ids = participants.map(participant => participant.id)
  for (let index = ids.length - 1; index > 0; index--) {
    const target = Math.floor(random() * (index + 1))
    ;[ids[index], ids[target]] = [ids[target], ids[index]]
  }
  const groups = Array.from({ length: count }, () => [] as string[])
  ids.forEach((id, index) => groups[index % count].push(id))
  return Object.fromEntries(groups.map((group, index) => [`第 ${index + 1} 組`, group]))
}

export function splitClassroomByScore(scores: Array<{ id: string; score: number | null }>): ClassroomGroups {
  const sorted = scores.filter(item => item.score !== null).sort((a, b) => b.score! - a.score!)
  let boundary = Math.ceil(sorted.length / 2)
  while (boundary < sorted.length && sorted[boundary - 1].score === sorted[boundary].score) boundary++
  if (boundary === sorted.length) {
    const first = sorted.findIndex(item => item.score === sorted.at(-1)?.score)
    if (first > 0) boundary = first
  }
  return {
    分數前半: sorted.slice(0, boundary).map(item => item.id),
    分數後半: sorted.slice(boundary).map(item => item.id),
    尚無計分紀錄: scores.filter(item => item.score === null).map(item => item.id),
  }
}
