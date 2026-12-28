import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { parseOriginalExamPages } from '../src/lib/originalExamParser.ts'
import { normalizeExamSuggestions } from '../supabase/functions/_shared/original-exam-answers.ts'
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

if (process.env.INTERACT_PGLITE) {
  const require = createRequire(import.meta.url)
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
