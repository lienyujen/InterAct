import { inferPublishedExamKeys, type ExamAnswerTask } from './original-exam-answers.ts'
import { originalExamNeedsAnswer } from './original-exam-draft.ts'
import type { OriginalExam } from './original-exam.ts'
import type { getAdminClient } from './supabase.ts'

type Client = ReturnType<typeof getAdminClient>
type Key = { item_id: string; accepted_answers: string[]; rubric: string }
type Item = Pick<ExamAnswerTask, 'type' | 'points' | 'prompt_text' | 'options' | 'allow_multiple'> & {
  id: string
  position: number
}
type Context = { session_id: string; question_id: string }

export function buildPublishedKeyRequests(exam: OriginalExam, items: Item[], keys: Key[], answeredIds?: ReadonlySet<string>) {
  const keyById = new Map(keys.map(key => [key.item_id, key]))
  return items.flatMap(item => {
    const index = item.position - 1
    const layout = exam.items[index]
    const key = keyById.get(item.id)
    if (!layout || !key || layout.reviewOnly || (answeredIds && !answeredIds.has(item.id))
      || !originalExamNeedsAnswer({ type: item.type, ...key })) return []
    const task: ExamAnswerTask = {
      number: layout.number, originalNumber: layout.originalNumber || layout.number,
      type: item.type, points: item.points, prompt_text: item.prompt_text, options: item.options,
      allow_multiple: item.allow_multiple, pair_prompts: layout.pairPrompts || [],
      passage: layout.group === null ? '' : exam.groups[layout.group]?.text || '',
    }
    let pages = [layout.page]
    if (typeof layout.numeric === 'boolean' || layout.regions?.length) {
      const first = exam.items.findLastIndex((entry, at) => at <= index && Boolean(entry.regions?.length))
      const regions = first >= 0 ? exam.items[first].regions : undefined
      if (regions?.length) {
        const next = exam.items.findIndex((entry, at) => at > first && Boolean(entry.regions?.length))
        const [section, printed] = layout.originalNumber.split('－')
        task.originalNumber = printed || section || layout.number
        task.visual = { section: printed ? section : '', regions, slot: index - first + 1,
          slots: (next < 0 ? exam.items.length : next) - first }
        pages = [...new Set(regions.map(region => region.page))]
      }
    }
    return [{ task, pages, key }]
  })
}

async function readPrintedPage(supabase: Client, context: Context, number: number) {
  const path = `sessions/${context.session_id}/screenshots/${context.question_id}/exam-${number}.jpg`
  const { data, error } = await supabase.storage.from('interact-screenshots').download(path)
  if (error || !data) throw new Error(`原卷第 ${number} 頁無法讀取。`)
  if (data.size > 4 * 1024 * 1024) throw new Error(`原卷第 ${number} 頁超過評分影像上限。`)
  const bytes = new Uint8Array(await data.arrayBuffer())
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
  return { number, base64: btoa(binary) }
}

const pgArray = (values: string[]) => `{${values.map(value => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"').join(',')}}`

export async function fillPublishedExamKeys(supabase: Client, context: Context, exam: OriginalExam,
  items: Item[], keys: Key[], answeredIds?: ReadonlySet<string>) {
  const requests = buildPublishedKeyRequests(exam, items, keys, answeredIds)
  if (!requests.length) return keys
  const groups = new Map<string, typeof requests>()
  for (const request of requests) {
    const signature = request.pages.join(',')
    const group = groups.get(signature)
    if (group) group.push(request)
    else groups.set(signature, [request])
  }
  const pageCache = new Map<number, ReturnType<typeof readPrintedPage>>()
  const results = new Map(keys.map(key => [key.item_id, key]))
  const queue = [...groups.values()].flatMap(group =>
    Array.from({ length: Math.ceil(group.length / 10) }, (_, index) => group.slice(index * 10, index * 10 + 10)))
  async function solve(batch: typeof requests) {
    const pages = await Promise.all(batch[0].pages.map(number => {
      const pending = pageCache.get(number) || readPrintedPage(supabase, context, number)
      pageCache.set(number, pending)
      return pending
    }))
    const suggestions = await inferPublishedExamKeys(batch.map(row => row.task), pages)
    await Promise.all(batch.map(async ({ key, task }) => {
      const suggestion = suggestions.find(row => row.number === task.number)
      if (!suggestion) return
      const next = { accepted_answers: key.accepted_answers.length ? key.accepted_answers : suggestion.accepted_answers,
        rubric: key.rubric.trim() ? key.rubric : suggestion.rubric }
      if (originalExamNeedsAnswer({ type: task.type, ...next })) return
      const { data, error } = await supabase.from('quiz_item_keys').update(next).eq('item_id', key.item_id)
        .eq('rubric', key.rubric).eq('accepted_answers', pgArray(key.accepted_answers)).select('*').maybeSingle()
      if (error) throw error
      if (data) results.set(key.item_id, data)
    }))
  }
  for (let index = 0; index < queue.length; index += 3) {
    const settled = await Promise.allSettled(queue.slice(index, index + 3).map(solve))
    for (const result of settled) if (result.status === 'rejected') console.warn('Original exam key generation incomplete', String(result.reason))
  }
  const missingIds = requests.filter(({ key, task }) => originalExamNeedsAnswer({ type: task.type, ...results.get(key.item_id)! }))
    .map(({ key }) => key.item_id)
  if (missingIds.length) {
    const { data, error } = await supabase.from('quiz_item_keys').select('*').in('item_id', missingIds)
    if (error) throw error
    for (const key of data || []) results.set(key.item_id, key)
  }
  return [...results.values()]
}

export async function warmPublishedExamKeys(supabase: Client, context: Context, exam: OriginalExam) {
  const { data: quiz, error: quizError } = await supabase.from('quizzes').select('id').eq('question_id', context.question_id).single()
  if (quizError || !quiz) throw quizError || new Error('Original exam unavailable.')
  const { data: items, error: itemError } = await supabase.from('quiz_items').select('*').eq('quiz_id', quiz.id).order('position')
  if (itemError || !items?.length) throw itemError || new Error('Original exam questions unavailable.')
  const { data: keys, error: keyError } = await supabase.from('quiz_item_keys').select('*').in('item_id', items.map(item => item.id))
  if (keyError || !keys) throw keyError || new Error('Original exam key rows unavailable.')
  await fillPublishedExamKeys(supabase, context, exam, items, keys)
}
