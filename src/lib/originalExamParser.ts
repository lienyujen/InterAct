import { originalExamPoints, type OriginalExam } from '../../supabase/functions/_shared/original-exam.ts'
import type { QuizPreview, QuizPreviewItem } from '../../supabase/functions/_shared/original-exam-draft.ts'
import { originalExamText } from './originalExamText.ts'
import type { VisualBlock } from './visualOriginalExam.ts'

export type Line = { text: string; x: number; y: number }
export type ParsedPage = { number: number; width: number; height: number; lines: Line[] }
export type OriginalExamPreview = {
  draft: QuizPreview
  layout: OriginalExam
  answerSeconds: number | null
  excludedPages: number[]
  visualBlocks?: VisualBlock[]
  visualAnswerKey?: string
  visualBackendPending?: boolean
}

const keyHeading = /^(?:(?:[一二三四五六七八九十]+|\d{1,2})[、.]\s*)?(?:[【[]\s*)?(?:(?:參考|参考|標準|标准|正確|正确)?(?:答案|解答)(?:(?:與|与|及|和)(?:原題對照|原题对照|評分(?:提示|標準|說明)?|评分(?:提示|标准|说明)?|解析)|對照表|对照表|速查表|解析|表)?|(?:模範|模范)?(?:解答|正答|正解)(?:例|一覧|と解説|・解説|と採点基準)?|answer keys?|answers(?: and explanations)?|solutions)\s*[】\]]?\s*(?::\s*(.*))?$/i
const keyNumber = /(?:^|\s+|[|;]\s*)(?:(?:第|問|问题|問題|question)\s*)?(\d{1,3})(?:\s*[題题]|\s*[.):、:-])\s*(?:\(\s*原題\s*\d+\s*\))?\s*:?\s*/gi
const compactChoiceKeys = /^(?:\s*(?:第|問)?\s*\d{1,3}(?:\s*[題题])?\s*[.):、:-]?\s*\(?\s*[A-Zアイウエオ]\s*\)?\s*[,/、|;]?)+$/i
const questionLine = /^(?:(?:第\s*)?(\d{1,3})(?:\s*[題题]\s*[:.)、]?|\s*[.)、])|(?:問題|问|問|question)\s*(\d{1,3})(?:\s*[:.)、]\s*|\s+))\s*(?:\(\s*(?:原題|原题|original)\s*(\d+)\s*\)\s*)?(.+)$/i
const optionMarks = /(?:^|\s+)(?:\(\s*([A-Zアイウエオ1-9])\s*\)|([A-Zアイウエオ])[.)、])\s*/g
const groupLine = /^(?:(?:閱|阅)讀(?:材料|文章|短文)|阅读(?:材料|文章|短文)|文章\s*[一二三四五六七八九十\d]*|材料\s*([一二三四五六七八九十\d]+)|(?:reading )?passage\s*\d*|読解(?:資料|文)\s*\d*)\s*[|:：]\s*(.+)$/i
const numberedGroupLine = /^\(\s*([一二三四五六七八九十]+)\s*\)$/
const materialId = /材料\s*([一二三四五六七八九十\d]+)/
const printedAnswerLine = /^(?:(?:作答|答|答案|answer)\s*:\s*[_＿—–.\s]*|[_＿—–.\s]{3,})$/i
const sectionLine = /^[一二三四五六七八九十]+[、.]\s*(.+)/
const matchingLine = /^(?:\(\s*(?:[a-z]|\d{1,2})\s*\)|[a-z][.)、])\s*.+$/

function optionParts(text: string) {
  const marks = [...text.matchAll(optionMarks)]
  if (marks[0]?.index !== 0) return []
  return marks.map((mark, index) => ({
    label: mark[1] || mark[2], value: text.slice(mark.index + mark[0].length, marks[index + 1]?.index).trim(),
  })).filter(option => option.value)
}

function readKeyLine(text: string, keys: Map<string, string>, columns: string[]) {
  const numbers = text.match(/^(?:題號|题号|question(?: no\.?|s)?)\s*:?\s*[|]?\s*((?:\d{1,3}[\s|]*)+)$/i)
  if (numbers) return numbers[1].match(/\d+/g) || []
  const row = text.match(/^(?:答案|解答|answers?)\s*:?\s*[|]?\s*(.+)$/i)
  if (columns.length && row) {
    const choices = row[1].split(/[\s|]+/).filter(Boolean)
    if (columns.length === choices.length) columns.forEach((number, index) => keys.set(number, choices[index]))
    return []
  }
  if (compactChoiceKeys.test(text)) {
    for (const [, number, answer] of text.matchAll(/(\d{1,3})(?:\s*[題题])?\s*[.):、:-]?\s*\(?\s*([A-Zアイウエオ])\s*\)?/gi)) keys.set(number, answer)
    return []
  }
  const starts = [...text.matchAll(keyNumber)]
  if (starts[0]?.index === 0) {
    for (const [index, start] of starts.entries()) {
      const answer = text.slice(start.index + start[0].length, starts[index + 1]?.index).trim()
      if (answer) keys.set(start[1], answer)
    }
  }
  return []
}

function orderingKey(options: string[], reference: string): string[] {
  const compact = (value: string) => value.normalize('NFKC').replace(/\s/g, '')
  const target = compact(reference).replace(/[。.!?！？]$/, '')
  function take(remaining: string[], rest: string): string[] | null {
    if (!remaining.length) return rest ? null : []
    for (const [index, value] of remaining.entries()) {
      const prefix = compact(value)
      if (!rest.startsWith(prefix)) continue
      const next = take(remaining.filter((_, at) => at !== index), rest.slice(prefix.length))
      if (next) return [value, ...next]
    }
    return null
  }
  return target && options.length <= 10 ? take(options, target) || [] : []
}

export function parseOriginalExamPages(pages: ParsedPage[], sourceFileId: string, separateKeys: ParsedPage[] = [], locale = 'zh-TW') {
  const copy = originalExamText(locale)
  const groups: OriginalExam['groups'] = []
  const groupStarts: { page: number; x: number; y: number }[] = []
  const items: QuizPreviewItem[] = []
  const placements: OriginalExam['items'] = []
  const keyByNumber = new Map<string, string>()
  const alternateOrders = new Set<number>()
  const groupById = new Map<string, number>()
  const visible = new Map<number, number>()
  const excludedPages: number[] = []
  let activeGroup: number | null = null
  let collectingPassage = false
  let readingKey = false
  let keyColumns: string[] = []
  let item: QuizPreviewItem | undefined
  let placement: OriginalExam['items'][number] | undefined
  let section = ''
  const visibleText: string[] = []
  for (const page of pages) {
    if (readingKey) excludedPages.push(page.number)
    else visible.set(page.number, 1)
    for (const line of page.lines) {
      const text = line.text
      const headingKey = !readingKey && text.match(keyHeading)
      if (headingKey && (!headingKey[1] || compactChoiceKeys.test(headingKey[1]) || /^(?:第\s*)?\d{1,3}[.):、:]/.test(headingKey[1]))) {
        if (line.y <= 0.14 || !visibleText.length) {
          visible.delete(page.number)
          excludedPages.push(page.number)
        } else {
          // Keep questions on a page that also starts an answer key.
          visible.set(page.number, Math.max(0, line.y - 0.028))
          excludedPages.push(page.number)
        }
        readingKey = true
        item = undefined
        collectingPassage = false
        if (headingKey[1]) keyColumns = readKeyLine(headingKey[1], keyByNumber, keyColumns)
        continue
      }
      if (readingKey) {
        const alternate = text.match(/第\s*(\d+)\s*[-~～至到]\s*(\d+)\s*題.*(?:語意|语意|語序|语序).*(?:其他答案|給分|给分)/)
        if (alternate) {
          for (let number = Number(alternate[1]); number <= Math.min(100, Number(alternate[2])); number += 1) alternateOrders.add(number)
        }
        keyColumns = readKeyLine(text, keyByNumber, keyColumns)
        continue
      }
      // Isolated running page numbers are not questions or passage text.
      if (line.y >= 0.96 && /^\d+$/.test(text)) continue
      visibleText.push(text)
      const numberedGroup = text.match(numberedGroupLine)
      const group = text.match(groupLine) || numberedGroup
      if (group) {
        const title = numberedGroup ? '（' + numberedGroup[1] + '）' : group[1] ? '材料' + group[1] + '｜' + group[2] : group[2]
        activeGroup = groups.push({ title, text: '' }) - 1
        groupStarts.push({ page: page.number, x: line.x, y: line.y })
        if (group[1]) groupById.set(group[1], activeGroup)
        collectingPassage = true
        item = undefined
        continue
      }
      if (item?.type === 'matching') {
        if (matchingLine.test(text)) {
          item.pair_prompts.push(text)
          continue
        }
        const options = optionParts(text)
        if (options.length) {
          item.options.push(...options.map(option => `(${option.label}) ${option.value}`))
          continue
        }
        if (/^(?:左欄|左栏|右欄|右栏|column [ab])\s*:?$/i.test(text)) continue
      }
      const heading = text.match(sectionLine)
      if (heading || /^(?:試題|试题|questions)$/i.test(text)) {
        section = heading?.[1] || ''
        collectingPassage = false
        item = undefined
        if (groupById.size) activeGroup = null
        continue
      }
      const question = text.match(questionLine)
      if (question) {
        collectingPassage = false
        const number = question[1] || question[2]
        const prompt = question[4]
        const header = prompt.match(/^【([^】]+)】/)?.[1] || section
        const groupRef = prompt.match(materialId)?.[1]
        const namedGroup = groups.findIndex(group => {
          const title = group.title.split('｜').at(-1)?.trim()
          return title && title.length >= 2 && prompt.includes(title)
        })
        const promptWithoutTag = prompt.replace(/^【[^】]+】\s*/, '')
        const reordered = /重排|重組|重组|排序|並べ替え|ordering|reorder/i.test(header)
        const matching = /配對|配对|配合|組み合わせ|マッチング|matching/i.test(header)
        const translation = /翻譯|翻译|翻訳|和訳|英訳|translation|translate/i.test(header) || /^(?:translate|翻訳して|和訳して|英訳して)\b/i.test(prompt)
        const translateTarget = /(?:譯|译)成([^,，。;；)]+)|\btranslate\s+into\s+([^,.;)]+)|([\p{Script=Han}]+語)に(?:翻訳|訳)する/iu.exec(section)?.slice(1).find(Boolean)?.trim()
        item = {
          type: matching ? 'matching' : reordered ? 'ordering' : /填空|填充|穴埋め|空欄補充|fill[ -]in[ -]the[ -]blank/i.test(header) ? 'fill_blank' : 'short_answer',
          prompt_text: reordered ? copy.ordering
            : translation && translateTarget ? copy.translate(translateTarget) + '\n' + promptWithoutTag : promptWithoutTag,
          options: reordered ? promptWithoutTag.split(/[/／]/).map(value => value.trim() === ',' ? '，' : value.trim()).filter(Boolean) : [],
          pair_prompts: [],
          points: 1, prompt_is_word: false, translations: {}, accepted_answers: [], rubric: '',
        }
        placement = { number, originalNumber: question[3] || '',
          group: groupRef ? groupById.get(groupRef) ?? activeGroup : namedGroup >= 0 ? namedGroup : activeGroup,
          page: page.number, x: line.x, y: line.y, labels: [], ...(translation ? { translation: true } : {}) }
        items.push(item)
        placements.push(placement)
        continue
      }
      if (collectingPassage && activeGroup !== null) {
        const group = groups[activeGroup]
        group.text += (group.text ? '\n' : '') + text
        continue
      }
      if (!item || !placement) continue
      if (printedAnswerLine.test(text)) {
        item = undefined
        continue
      }
      const options = optionParts(text)
      if (options.length && item.type !== 'ordering') {
        for (const option of options) {
          placement.labels.push(option.label)
          item.options.push(option.value)
        }
      } else if (!item.options.length) {
        item.prompt_text += '\n' + text
      } else if (item.type === 'ordering') {
        item.options.push(...text.split(/[/／]/).map(value => value.trim()).filter(Boolean))
      } else {
        item.options[item.options.length - 1] += '\n' + text
      }
    }
  }
  if (!items.length || items.length > 100) throw new Error(copy.numbering)
  if (new Set(placements.map(entry => entry.number)).size !== items.length || placements.some(entry => !visible.has(entry.page))) {
    throw new Error(copy.layout)
  }
  const header = visibleText.slice(0, 15).join('\n')
  const minutes = Number(header.match(/(?:作答時間|考試時間|建議時間|建议时间|time(?: limit)?)\s*:\s*(\d+)\s*(?:分鐘|分钟|minutes?|min)/i)?.[1])
  const uniformPoints = Number(visibleText.join('\n').match(/每(?:小)?題\s*(\d+(?:\.\d+)?)\s*分/)?.[1])
  const statedTotal = Number(header.match(/(?:總分|满分|總計|總配分)\s*[:：]?\s*(\d+(?:\.\d+)?)/)?.[1])
  const multiple = /(?:全部選出|可[複复]選|可复选|多[選选][題题]|[複复]選題|複数選択|すべて選|select all that apply)/i
  for (const page of separateKeys) {
    let columns: string[] = []
    for (const line of page.lines) columns = readKeyLine(line.text.match(keyHeading)?.[1] || line.text, keyByNumber, columns)
  }
  items.forEach((current, index) => {
    const metadata = placements[index]
    const rawKey = keyByNumber.get(metadata.number) || ''
    const explicitPoints = Number(current.prompt_text.match(/[（(]\s*(\d+(?:\.\d+)?)\s*分\s*[）)]/)?.[1])
    current.points = explicitPoints > 0 ? explicitPoints : uniformPoints > 0 ? uniformPoints
      : statedTotal > 0 ? Math.round(originalExamPoints(index, items.length) * statedTotal) / 100
        : originalExamPoints(index, items.length)
    if (current.type === 'matching') {
      if (current.pair_prompts.length < 2 || current.pair_prompts.length !== current.options.length || new Set(current.options).size !== current.options.length) {
        throw new Error(copy.matchingError(metadata.number))
      }
      const labels = rawKey.match(/[A-Zアイウエオ]/g) || []
      const selected = labels.map(label => current.options.find(option => option.startsWith(`(${label}) `)))
      if (selected.length === current.options.length && selected.every((option): option is string => !!option) && new Set(selected).size === selected.length) {
        current.accepted_answers = selected
      }
      current.checkKey = !current.accepted_answers.length
      return
    }
    if (current.type === 'ordering') {
      if (new Set(current.options).size !== current.options.length || current.options.length < 2) {
        throw new Error(copy.orderingError(metadata.number))
      }
      current.accepted_answers = orderingKey(current.options, rawKey)
      if (alternateOrders.has(Number(metadata.number))) {
        metadata.alternateOrder = true
        current.rubric = copy.alternativeOrder
      }
    } else if (current.options.length >= 2) {
      if (new Set(metadata.labels).size !== metadata.labels.length) throw new Error(copy.duplicateOption)
      // Keep the printed option label as part of the stored answer value.
      current.options = current.options.map((option, at) => `(${metadata.labels[at]}) ${option}`)
      current.type = 'multiple_choice'
      current.allow_multiple = multiple.test(current.prompt_text) || multiple.test(header)
      const leadingKey = rawKey.match(/^\s*\(?\s*([A-Zアイウエオ1-9](?:\s*[,、/／+]\s*[A-Zアイウエオ1-9])*)\s*\)?(?=[.\s、:：。]|$)/i)?.[1] || ''
      const selected = leadingKey.toUpperCase().match(/[A-Zアイウエオ1-9]/g) || []
      if (selected.length && selected.every(label => metadata.labels.includes(label)) && (current.allow_multiple || selected.length === 1)) {
        current.accepted_answers = [...new Set(selected)].map(label => current.options[metadata.labels.indexOf(label)])
      }
    } else {
      if (current.type === 'fill_blank' || /_{2,}|填空|穴埋め|空欄|fill in the blank/i.test(current.prompt_text)) {
        current.type = 'fill_blank'
        current.accepted_answers = rawKey.replace(/\s*\([^)]*\)\s*[。.]?$/, '').replace(/[。.]$/, '')
          .split(/[/／、]/).map(value => value.trim()).filter(Boolean)
      } else if (rawKey) {
        current.rubric = metadata.translation ? copy.translationKey(rawKey) : rawKey
      }
    }
    current.checkKey = current.type === 'short_answer' ? !current.rubric : !current.accepted_answers.length
  })
  const answerSeconds = minutes > 0 && minutes <= 180 ? minutes * 60 : null
  for (const [index, group] of groups.entries()) {
    const related = placements.findIndex(item => item.group === index)
    const source = groupStarts[index]
    const following = placements.findIndex(item => item.page > source.page || (item.page === source.page && item.y > source.y))
    group.beforeItem = related >= 0 ? related : following >= 0 ? following : items.length - 1
  }
  const draft: QuizPreview = {
    id: crypto.randomUUID(), title: (visibleText[0] && !numberedGroupLine.test(visibleText[0]) ? visibleText[0] : copy.title).slice(0, 200), direction: '',
    requestedType: 'random', sourceFileId, graded: true, coaching: false, surveyDescription: null, items,
  }
  return { draft, groups, groupStarts, placements, visible, excludedPages, answerSeconds }
}
