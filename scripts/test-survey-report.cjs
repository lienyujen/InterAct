const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const ExcelJS = require('exceljs')

function load(source, globals = {}) {
  const context = { exports: {}, require, ...globals }
  const compiled = ts.transpile(source, {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  })
  vm.runInThisContext(`(function(${Object.keys(context).join(',')}) {\n${compiled}\n})`)(...Object.values(context))
  return context.exports
}

async function main() {
  const edge = fs.readFileSync('supabase/functions/presenter-action/index.ts', 'utf8')
  const helpers = edge.slice(edge.indexOf('async function readQuizResultPages'), edge.indexOf('const uuidPattern'))
  const { readQuizResultByIds } = load(`${helpers}\nexport { readQuizResultByIds }`)
  const ids = Array.from({ length: 101 }, (_, i) => `attempt-${i}`)
  const storedAnswers = ids.flatMap(attempt => Array.from({ length: 12 }, (_, i) => `${attempt}-${i}`))
  const requests = []
  const retrieved = await readQuizResultByIds(ids, async (batch, from, to) => {
    requests.push([batch.length, from, to])
    const rows = batch.flatMap(id => storedAnswers.filter(row => row.startsWith(`${id}-`)))
    return { data: rows.slice(from, to + 1), error: null }
  })
  assert.deepEqual(Array.from(retrieved), storedAnswers)
  assert.deepEqual(requests, [[100, 0, 499], [100, 500, 999], [100, 1000, 1499], [1, 0, 499]])

  const surveyOptions = load(fs.readFileSync('supabase/functions/_shared/survey-options.ts', 'utf8'))
  let exported
  const { exportSessionReport } = load(fs.readFileSync('src/lib/exportSessionReport.ts', 'utf8'), {
    Blob, URL: { createObjectURL(blob) { exported = blob }, revokeObjectURL() {} },
    document: { body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
    window: { setTimeout() {} },
    require(name) {
      if (name.endsWith('/survey-options')) return surveyOptions
      if (name === './participation') return { badgeText: () => '', buzzerWinsFrom: () => new Map(), participationRows: () => [] }
      return name === 'exceljs' ? ExcelJS : {}
    },
  })
  const now = '2026-12-23T01:02:03Z'
  const question = (id, title) => ({ id, type: 'custom_quiz', title, status: 'stopped', options: [] })
  const quiz = (id, title, graded) => ({ id, question_id: id, title, graded })
  const item = (id, position, extra) => ({
    id, quiz_id: 'survey', position, type: 'multiple_choice', prompt_text: id, points: 0, options: [], ...extra,
  })
  const attempt = (id, quizId, participant, maxScore = 0) => ({
    id, quiz_id: quizId, question_id: quizId, participant_id: participant, participant_name: '同名',
    submitted_at: now, status: 'graded', max_score: maxScore,
  })
  const answer = (attemptId, itemId, values, answerText = null, score = null) => ({
    attempt_id: attemptId, item_id: itemId, answer_values: values, answer_text: answerText, score, created_at: now,
  })
  const arrays = Object.fromEntries([
    'aiSummaries', 'screenshots', 'sharedContents', 'messages', 'writtenGrades', 'buzzerEvents',
    'participantPoints', 'fileResponses', 'boardPosts', 'audioResponses', 'captionSegments', 'exitTickets',
  ].map(key => [key, []]))
  const analysis = {
    executive_summary: '測試報告', engagement_analysis: { participation_observations: [], danmaku_observations: [] },
    learning_analysis: { strengths: [], misconceptions: [] },
    teaching_recommendations: { immediate_actions: [], next_lesson_actions: [], follow_up_questions: [] }, limitations: [],
  }
  await exportSessionReport({
    ...arrays, session: { title: '測試', started_at: now, ended_at: now },
    participants: ['first', 'second'].map(id => ({ id, name: '同名', joined_at: now, last_seen_at: now })),
    questions: [question('survey', '第一份'), question('graded', '計分測驗'), question('again', '第二份')],
    answers: [{ question_id: 'survey', participant_id: 'first', answer_text: '[問卷已送出]', submitted_at: now }],
    customQuizResults: {
      quizzes: [quiz('survey', '第一份', false), quiz('graded', '計分測驗', true), quiz('again', '第二份', false)],
      items: [
        item('單選', 1, { options: ['好', '很好'] }),
        item('矩陣', 2, { options: ['否', '是'], survey_details: { matrix_rows: ['效率', '協作'] } }),
        item('複選', 3, { options: ['甲', '乙', '其他'], allow_multiple: true }),
        item('原文', 4, { type: 'short_answer' }),
        item('測驗', 1, { quiz_id: 'graded', options: ['A'], points: 10 }),
        item('續答', 1, { quiz_id: 'again', type: 'short_answer' }),
      ],
      attempts: [attempt('one', 'survey', 'first'), attempt('two', 'survey', 'second'),
        attempt('three', 'again', 'first'), attempt('scored', 'graded', 'first', 10)],
      answers: [
        answer('one', '單選', ['很好']), answer('one', '矩陣', ['是', '否']),
        answer('one', '複選', ['甲', '其他'], '自己的選項'), answer('one', '原文', null, '=文字\n第二行'),
        answer('two', '矩陣', ['', '是']), answer('two', '複選', []),
        answer('three', '續答', null, '另一份'), answer('scored', '測驗', ['A'], null, 10),
      ],
      keys: [],
    },
  }, analysis, { average_response_rate: 100, correct_rate: null })

  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(await exported.arrayBuffer())
  const sheet = workbook.getWorksheet('問卷填答')
  const first = sheet.getRow(2)
  const second = sheet.getRow(3)
  assert.equal(sheet.rowCount, 3, 'One respondent row across multiple surveys, even if names match')
  assert.equal(first.getCell(2).value, 'first')
  assert.equal(second.getCell(2).value, 'second')
  assert(first.getCell(3).value instanceof Date)
  assert.match(sheet.getCell('D1').note, /2＝很好/)
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => first.getCell(i + 4).value),
    [2, 2, 1, 1, 0, 1, '自己的選項', '=文字\n第二行'])
  assert.deepEqual(Array.from({ length: 8 }, (_, i) => second.getCell(i + 4).value),
    [null, null, 2, null, null, null, null, null])
  assert.equal(first.getCell(13).value, '另一份')
  assert.equal(second.getCell(12).value, null)
  assert.equal(workbook.getWorksheet('題目').rowCount, 2)
  assert.equal(workbook.getWorksheet('答案').rowCount, 2)
  assert.equal(workbook.getWorksheet('自訂測驗總成績').rowCount, 2)
  console.log('PASS: all 1,212 paged responses, one row per respondent, code notes, matrix rows, 1/0 vs blank, original text and graded quiz isolation')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
