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

const playfulNames = [
  ['🦥', '慢吞吞閃電隊'], ['🐙', '章魚八隻手'], ['🍉', '西瓜有籽隊'], ['🦆', '鴨力山大'],
  ['🦖', '暴龍抱抱隊'], ['🛸', '外星人來借筆'], ['🦊', '狐狸沒在狐鬧'], ['🐧', '企鵝不怕冷'],
  ['🍜', '泡麵三分鐘'], ['🐢', '烏龜超車隊'], ['🧋', '珍珠加到滿'], ['🌵', '仙人掌怕癢'],
  ['🦀', '螃蟹直直走'], ['🦦', '水獺摸魚隊'], ['🍄', '蘑菇開會中'], ['🐝', '蜜蜂忙到飛'],
  ['🥟', '水餃浮起來'], ['🦉', '貓頭鷹早起'], ['🚀', '火箭去買菜'], ['🐈', '橘貓巡邏隊'],
]

export function playfulGroupName(used: string[]) {
  const available = playfulNames.filter(([, name]) => !used.includes(name))
  const [icon, base] = (available.length ? available : playfulNames)[Math.floor(Math.random() * (available.length || playfulNames.length))]
  let name = base
  for (let number = 2; used.includes(name); number++) name = `${base} ${number}`
  return { name, icon }
}

export function groupStandings(state: import('../types').ClassroomGroupState | null | undefined, scores: { id: string; score: number }[]) {
  const result = new Map<string, { id: string; average: number; rank: number; total: number }>()
  if (!state) return result
  const sums = new Map<string, { sum: number; count: number }>()
  for (const { id, score } of scores) {
    const groupId = state.members[id]
    if (!groupId) continue
    const group = sums.get(groupId) || { sum: 0, count: 0 }
    group.sum += score
    group.count++
    sums.set(groupId, group)
  }
  const ordered = state.groups.flatMap(({ id }) => {
    const group = sums.get(id)
    return group ? [{ id, average: group.sum / group.count }] : []
  }).sort((a, b) => b.average - a.average)
  let rank = 0
  ordered.forEach((group, index) => {
    if (index === 0 || group.average !== ordered[index - 1].average) rank = index + 1
    result.set(group.id, { ...group, rank, total: ordered.length })
  })
  return result
}
