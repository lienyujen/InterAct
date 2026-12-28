import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { parseOriginalExamPages } from '../src/lib/originalExamParser.ts'
import { flattenVisualExam, visualOriginalBlocks } from '../src/lib/visualOriginalExam.ts'
import { normalizeExamSuggestions } from '../supabase/functions/_shared/original-exam-answers.ts'
import { buildPublishedKeyRequests } from '../supabase/functions/_shared/original-exam-key-inference.ts'
import { originalExamNeedsAnswer, validOriginalExamItems } from '../supabase/functions/_shared/original-exam-draft.ts'

const file = '11111111-1111-4111-8111-111111111111'
const page = (number, texts) => ({ number, width: 600, height: 800,
  lines: texts.map((text, index) => ({ text, x: 0.1, y: 0.1 + index * .07 })),
})
const exam = parseOriginalExamPages([
  page(1, ['物理測驗', '作答時間: 25 分鐘', '每題 10 分', '1. 請寫出受力方程式。', '2. 以下何者為力的單位？', '(A) 牛頓 (B) 公尺']),
  page(2, ['答案與評分說明', '1. F = ma', '2. A']),
], file)
assert.deepEqual(exam.placements.map(item => item.number), ['1', '2'])
assert.equal(exam.answerSeconds, 1500)
assert.deepEqual(exam.excludedPages, [2])
assert.deepEqual(exam.draft.items.map(item => item.points), [10, 10])
assert.deepEqual(exam.draft.items[1].options, ['(A) 牛頓', '(B) 公尺'])
assert(!exam.draft.items.some(originalExamNeedsAnswer))
assert(validOriginalExamItems(exam.draft.items))
const suggestions = normalizeExamSuggestions(exam.draft.items.map((item, index) => ({ ...item, number: String(index + 1) })), {
  answers: [
    { number: '1', option_numbers: [], answers: ['F = ma'], rubric: '方程式正確。', handwriting: true },
    { number: '2', option_numbers: [1], answers: [], rubric: '', handwriting: true },
  ],
})
assert.deepEqual(suggestions.map(item => item.handwriting), [true, false])

const layoutLines = (texts, x) => texts.map(([text, y, blanks]) => ({ text, x, y, blanks }))
const visual = visualOriginalBlocks([
  { number: 1, columns: [
    layoutLines([['數學試卷', .07], ['一、計算題 (每題 4 分,共 8 分)', .11], ['1. 759 × 3 = ( )', .2, 1], ['2. 寫出算式。', .5]], .08),
    layoutLines([['試卷', .07], ['二、看圖填填看 (每個答案 2 分,共 6 分)', .11], ['1. 依圖填答。', .2], ['A ( )', .68, 1], ['B ( )', .77, 1]], .55),
  ] },
  { number: 2, columns: [layoutLines([['C ( )', .09, 1], ['三、填填看', .2], ['1.', .3]], .08), []] },
], true)
const { items: visualItems, placements: visualItemsLayout } = flattenVisualExam(visual.blocks)
assert.deepEqual(visual.blocks.map(block => [block.section, block.number, block.slots.length]), [['一','1',1], ['一','2',1], ['二','1',3], ['三','1',0]])
assert.equal(visual.blocks[1].regions.length, 1, 'page header in the other column is not a continuation')
assert.deepEqual(visual.blocks[2].regions.map(region => region.page), [1, 2])
assert.equal(visualItems.reduce((sum, item) => sum + item.points, 0), 14)
assert.equal(visualItemsLayout[0].workings, true)
assert.equal(visualItemsLayout[1].handwriting, true)
assert.equal(visualItemsLayout.filter(item => item.originalNumber === '二－1' && item.regions?.length).length, 1)
const tasks = buildPublishedKeyRequests({ groups: [], pages: [], items: visualItemsLayout },
  visualItems.map((item, index) => ({ ...item, id: 'slot-' + index, position: index + 1 })),
  visualItems.map((item, index) => ({ item_id: 'slot-' + index, accepted_answers: index === 0 ? ['2277'] : [], rubric: item.rubric })),
  new Set(['slot-0', 'slot-4']))
assert.equal(tasks.length, 1, 'only an unanswered key for a submitted field needs inference')
assert.deepEqual(tasks[0].pages, [1, 2])
assert.equal(tasks[0].task.visual.slot, 3)
assert.equal(tasks[0].task.visual.slots, 3)

const require = createRequire(import.meta.url)
const ts = require('typescript')
const writes = new Map()
const gradingRows = {
  quiz_attempts: [{ id: 'attempt', quiz_id: 'exam', max_score: 10 }],
  quiz_items: [{ id: 'number', position: 1, type: 'fill_blank', points: 2 },
    { id: 'correct', position: 2, type: 'fill_blank', points: 2 },
    { id: 'manual', position: 3, type: 'short_answer', points: 6 }],
  quiz_item_answers: [{ id: 'a', item_id: 'number', answer_text: '15', image_path: 'optional.png' },
    { id: 'b', item_id: 'correct', answer_text: '２，２７７' },
    { id: 'c', item_id: 'manual', image_path: 'whole-question.png' }],
  quiz_item_keys: [{ item_id: 'number', accepted_answers: ['1.5'] },
    { item_id: 'correct', accepted_answers: ['2277'] }, { item_id: 'manual', accepted_answers: [] }],
}
const client = {
  get storage() { throw new Error('Optional and teacher-review images must not be sent to AI') },
  from(table) {
    const query = {
      select: () => query, order: () => query, in: () => query,
      update(values) { query.values = values; return query },
      eq(_key, id) { if (query.values) writes.set(id, query.values); return query },
      single: async () => ({ data: gradingRows[table][0] }),
      maybeSingle: async () => ({ data: gradingRows[table][0] }),
      then: resolve => resolve({ data: gradingRows[table] }),
    }
    return query
  },
}
const grading = {}
runInNewContext(ts.transpileModule(readFileSync('supabase/functions/_shared/custom-quiz.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, {
  exports: grading, console,
  require: file => ({
    './supabase.ts': { getAdminClient: () => client },
    './original-exam-draft.ts': { originalExamNeedsAnswer },
    './original-exam-key-inference.ts': { fillPublishedExamKeys: async (_supabase, _attempt, _layout, _items, keys) => keys },
    './ai.ts': { callAiJson: () => { throw new Error('Exact numeric answers do not use AI') }, errorDetail: error => error.message },
  })[file] || {},
})
await grading.gradeCustomQuizAttempt('attempt', { items: [{ numeric: true, workings: true }, { numeric: true }, { reviewOnly: true }] })
assert.equal(writes.get('a').score, 0, '15 is not 1.5')
assert.equal(writes.get('b').score, 2)
assert.equal(writes.get('c').score, null)
assert.equal(writes.get('attempt').max_score, 4)
assert.equal(writes.get('attempt').total_score, 2)
gradingRows.quiz_item_keys[0].accepted_answers = []
writes.clear()
await grading.gradeCustomQuizAttempt('attempt', { items: [{ numeric: true, workings: true }, { numeric: true }, { reviewOnly: true }] })
assert.equal(writes.get('attempt').status, 'failed', 'an unresolved answer must be retryable')
assert.match(writes.get('attempt').error_message, /AI 參考答案尚未完成/)
assert.equal(writes.has('a'), false, 'an unresolved answer is not recorded as zero')

if (process.env.INTERACT_PGLITE) {
  const { PGlite } = require(process.env.INTERACT_PGLITE)
  const db = new PGlite()
  try {
    await db.exec(`
      create role service_role; create role anon; create role authenticated;
      create schema storage;
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit int,allowed_mime_types text[]);
    `)
    const schema = readFileSync('supabase/schema.sql', 'utf8').replaceAll('\r\n','\n')
    for (const table of ['sessions', 'participants', 'screenshots', 'questions', 'answers', 'quizzes', 'quiz_items', 'quiz_item_keys', 'quiz_attempts', 'quiz_item_answers']) {
      const sql = new RegExp(`create table if not exists public\\.${table} \\([\\s\\S]*?\\n\\);`).exec(schema)
      assert(sql, table)
      await db.exec(sql[0])
    }
    const begin = schema.indexOf('alter table public.quizzes add column if not exists graded')
    const end = schema.indexOf('create or replace function public.submit_classroom_survey(', begin)
    await db.exec(schema.slice(begin, end))
    await db.exec('alter table questions add target_participant_ids uuid[], add assignment_audience uuid[]')
    const migration = readFileSync('supabase/migrations/20261228055634_original_exam_handwriting.sql', 'utf8')
    await db.exec(migration)
    await db.exec(migration)
    const session = (await db.query("insert into sessions(title,code) values ('試卷','EXAM') returning id")).rows[0].id
    const person = (await db.query("insert into participants(session_id,name,device_id) values ($1,'Learner','device') returning id", [session])).rows[0].id
    const layout = { items: [{ number: '1', handwriting: true }, { number: '2' }], collectOnly: false }
    const publish = () => db.query('select publish_original_exam($1,$2,$3,$4,$5,$6,$7) q', [session,file,'測驗',[person],1500,JSON.stringify(layout),JSON.stringify(exam.draft.items)])
    const q = (await publish()).rows[0].q
    assert.equal(q.answer_seconds, 1500)
    assert.equal((await publish()).rows[0].q.id, q.id)
    const quiz = (await db.query('select * from quizzes where question_id=$1', [q.id])).rows[0]
    const item = (await db.query('select id from quiz_items where quiz_id=$1 order by position limit 1', [quiz.id])).rows[0]
    const image = 'sessions/test/drawing.png'
    const submit = () => db.query("select submit_original_exam($1,$2,$3,$4,'Learner',$5,$6) attempt",
      [session,q.id,quiz.id,person,crypto.randomUUID(),JSON.stringify([{ item_id: item.id, image_path: image }])])
    const result = (await submit()).rows[0].attempt
    assert.equal(result.status, 'grading')
    assert.equal((await db.query('select image_path from quiz_item_answers where attempt_id=$1', [result.id])).rows[0].image_path, image)
    await assert.rejects(submit, error => error.code === '23505')
    await db.query("update questions set status='stopped' where id=$1", [q.id])
    await assert.rejects(submit, /已停止/)
  } finally {
    await db.close()
  }
}
console.log('PASS: original question order, excluded key page, marks, AI response mode, atomic publish and handwritten submission')
