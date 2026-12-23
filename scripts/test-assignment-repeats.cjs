const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const { createHash, randomUUID: uuid } = require('node:crypto')
const compile = source => ts.transpile(source, { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX })
function load(file, loadDependency) {
  const exports = {}
  vm.runInNewContext(compile(fs.readFileSync(file, 'utf8')), { exports, require: loadDependency })
  return exports
}
async function main() {
  const { pendingAssignment } = load('src/lib/assignmentProgress.ts')
  const progress = { questionId: 'q', type: 'poll', status: 'active', expectedIds: ['a', 'b', 'b'], submittedIds: ['a', 'removed'], round: 1 }
  assert.equal(pendingAssignment(progress).pending.join(), 'b')
  assert.equal(pendingAssignment({ ...progress, status: 'stopped' }).closed, true)
  for (const type of ['board', 'camera_poll', 'send_screen']) assert.equal(pendingAssignment({ ...progress, type }), null)
  const { repeatScoring } = load('src/lib/repeatScoring.ts')
  const scoring = repeatScoring([{ id: 'q1', created_at: '1' }, { id: 'q2', repeat_root_id: 'q1', created_at: '2' }])
  const rows = scoring.latest([{ question_id: 'q1', participant_id: 'a', submitted_at: '1' }, { question_id: 'q2', participant_id: 'a', submitted_at: '2' }, { question_id: 'q1', participant_id: 'b', submitted_at: '1' }])
  assert.equal(rows.length, 2); assert.equal(rows.find(r => r.participant_id === 'a').submitted_at, '2')
  assert.ok(rows.every(r => r.question_id === 'q1'))
  assert.equal(scoring.latest([{ question_id: 'q2', participant_id: 'a', submitted_at: '2' }, { question_id: 'q2', participant_id: 'a', submitted_at: '3' }]).length, 2, 'Multi-page uploads stay together')
  const { participationRows } = load('src/lib/participation.ts', () => ({ repeatScoring }))
  const hotspots = [
    { id: 'q1', type: 'hotspot', hotspot_live: true, created_at: '1' },
    { id: 'q2', type: 'hotspot', hotspot_live: true, repeat_root_id: 'q1', repeat_number: 2, created_at: '2' },
  ]
  const input = {
    participants: [{ id: 'a', joined_at: '2026-12-06T10:00:00Z', last_seen_at: '2026-12-06T10:01:00Z' }],
    endedAt: '2026-12-06T10:01:00Z',
    questions: hotspots,
    messages: [],
    quizAttempts: [],
  }
  const firstPins = { question_id: 'q1', participant_id: 'a', is_correct: null, submitted_at: '1', hotspot_score: 4 }
  const nextPins = { ...firstPins, question_id: 'q2', submitted_at: '2', hotspot_score: 2 }
  assert.equal(participationRows({ ...input, answers: [{ ...firstPins, hotspot_score: null }] })[0].score, 0)
  assert.equal(participationRows({ ...input, answers: [firstPins] })[0].score, 4)
  const [total] = participationRows({ ...input, answers: [firstPins, nextPins] })
  assert.equal(total.score, 2, 'The latest round contributes its question score directly to the total')
  assert.equal(total.answerCount, 1)
  const { renderToStaticMarkup } = require('react-dom/server')
  function component(file, name) {
    const exports = {}; vm.runInNewContext(compile(fs.readFileSync(file, 'utf8')), { exports, require: name => name === '../lib/edition' ? { isPlusEdition: true } : require(name), window: {} }); return exports[name]
  }
  const Control = component('src/components/QuestionStopControl.tsx', 'QuestionStopControl')
  const Panel = component('src/components/PresenterControlPanel.tsx', 'PresenterControlPanel')
  for (const closed of [false, true]) {
    const html = renderToStaticMarkup(require('react').createElement(Panel, { session: {}, onlineCount: 2, raisedCount: 1,
      submission: { pending: [{ id: 'a', label: '匿名學員 1', online: true }], total: 2, closed, error: false } }))
    assert.equal(html.includes('submission-counter'), !closed, 'Stopping removes the entire counter, including its dropdown')
    for (const label of ['開始搶答', '抽籤', '教師端設定']) assert.ok(html.includes(label), `${label} stays available`)
  }
  for (const type of ['poll','rating','multiple_choice','true_false','short_answer','pronunciation','oral_response','file_upload','drawing','hotspot','ordering','matching','board','camera_poll','custom_quiz','send_screen']) {
    for (const isCurrentQuestion of [true, false]) {
      const html = renderToStaticMarkup(require('react').createElement(Control, { question: { type, status: 'active' }, isCurrentQuestion, canRepeat: true }))
      assert.equal((html.match(/aria-label="再做一次"/g) || []).length, 1)
    }
  }
  const backend = fs.readFileSync('supabase/functions/presenter-action/index.ts', 'utf8')
  assert.ok(backend.indexOf("action === 'repeat_assignment'") > backend.indexOf('講者權限驗證失敗'))
  const presenterSource = fs.readFileSync('src/routes/PresenterPage.tsx','utf8')
  const tree = ts.createSourceFile('PresenterPage.tsx',presenterSource,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX)
  let repeatNode
  function visit(node) { if (ts.isFunctionDeclaration(node) && node.name?.text==='nextRound') repeatNode=node; ts.forEachChild(node,visit) }
  visit(tree)
  for (const type of ['multiple_choice','custom_quiz','file_upload','drawing','oral_response','pronunciation','board','send_screen','camera_poll']) {
    const calls=[], state={}, question={ id:'historical', type, options:['A','B'], camera_gesture_map:['one','two'], camera_result: { mode: 'poster' } }
    const context={ question, repeatLock:{current:false}, getPresenterToken:()=> 'token', sessionId:'session', crypto:require('node:crypto'),
      questionScreenshotUrl:'image.png', fetch:async()=>({blob:async()=>new Blob(['image'],{type:'image/png'})}), File, Blob,
      localStorage:{setItem(){}}, window:{interactDesktop:{openCameraPoll:async()=>calls.push('camera')}},
      cancelCameraPoll(){}, edgeFunctionErrorMessage:async()=> 'failed',
      requireSupabase:()=>({functions:{invoke:async(_name,{body})=>{calls.push(body);return {data:{question:{id:'fresh'}}}}}}),
      showDispatchedQuestion:q=>{state.question=q},
    }
    for(const name of ['CaptureFile','CameraPollRequest','CameraPollResult','CameraPollError','ControlsOpen']) context['set'+name]=value=>{state[name]=value}
    vm.runInNewContext(compile(repeatNode.getText(tree))+';exports.run=nextRound',{...context,exports:state})
    await state.run()
    assert.equal(context.repeatLock.current,false)
    if(type==='camera_poll') {assert.ok(calls.includes('camera'));assert.equal(state.CameraPollResult,null);assert.equal(state.CameraPollRequest.type,'camera_poll');assert.equal(state.CameraPollRequest.cameraPreset,'poster')}
    else {assert.equal(calls[0].questionId,'historical');assert.equal(calls[0].action,'repeat_assignment');assert.equal(state.question.id,'fresh')}
  }
  const sql = fs.readFileSync('supabase/migrations/20261122010831_assignment_repeats_progress.sql', 'utf8')
  const boardsSql = fs.readFileSync('supabase/migrations/20261203060619_keep_multiple_boards_open.sql', 'utf8')
  const groupedSql = fs.readFileSync('supabase/migrations/20261203142933_grouped_question_dispatch.sql', 'utf8')
  const groupsSql = fs.readFileSync('supabase/migrations/20261204013830_classroom_group_self_selection.sql', 'utf8')
  const writtenSql = fs.readFileSync('supabase/migrations/20261202015559_written_question_grading.sql', 'utf8')
  const schema = fs.readFileSync('supabase/schema.sql', 'utf8').replaceAll('\r','')
  // The self-host schema inlines the later pause migration into grouped repeats.
  const prePauseSchema = schema
    .replace('alter table public.questions add column if not exists hotspot_pins_paused boolean not null default false;\n', '')
    .replace('  q.hotspot_pins_paused:=false;\n', '')
  for (const migration of [sql.replace("and (type<>'board' or source.type='board');", "and type<>'board';"), boardsSql, writtenSql, groupedSql, groupsSql]) {
    assert.ok(prePauseSchema.includes(migration.replaceAll('\r','').trim()))
  }
  const pauseSql = fs.readFileSync('supabase/migrations/20261222154748_pause_live_hotspot_pins.sql', 'utf8').replaceAll('\r','')
  assert.ok(schema.includes(pauseSql.split('\n')[0]))
  for (const name of ['repeat_assignment', 'save_hotspot_pins']) {
    const signature = `create or replace function public.${name}(`
    const start = pauseSql.indexOf(signature)
    const end = pauseSql.indexOf('$$;', start) + 3
    assert.ok(start >= 0 && end > start)
    assert.ok(schema.slice(schema.lastIndexOf(signature)).startsWith(pauseSql.slice(start, end)), name)
  }
  if (process.env.INTERACT_PGLITE) {
    const { PGlite } = require(process.env.INTERACT_PGLITE)
    const db = new PGlite()
    await db.exec('create role anon; create role authenticated; create role service_role bypassrls;')
    for (const match of schema.matchAll(/create table if not exists public\.\w+ \([\s\S]*?\n\);/g)) await db.exec(match[0])
    for (const column of ['board_formats', 'board_max_posts', 'board_revealed_at']) {
      const definition = schema.split('\n').find(line => line.includes(`add column if not exists ${column} `))
      await db.exec(`alter table public.questions ${definition.trim().replace(/[,;]$/, '')};`)
    }
    await db.exec(sql); await db.exec(sql)
    await db.exec(boardsSql); await db.exec(boardsSql)
    await db.exec(writtenSql); await db.exec(writtenSql)
    await db.exec(`
      create schema realtime;
      create table public.test_broadcasts(payload jsonb, event text, topic text);
      create function realtime.send(payload jsonb, event text, topic text, private boolean)
      returns void language sql as $$ insert into public.test_broadcasts select payload, event, topic; $$;
    `)
    await db.exec(groupedSql); await db.exec(groupedSql)
    const session = uuid(), other = uuid(), a = uuid(), b = uuid(), late = uuid()
    await db.query("insert into sessions(id,title,code) values ($1,'test','test-a'),($2,'other','test-b')", [session, other])
    await db.query("insert into participants(id,session_id,name,device_id) values ($1,$3,'A','a'),($2,$3,'B','b')", [a,b,session])
    async function question(type, sid=session) { return (await db.query("insert into questions(session_id,type,title,options) values ($1,$2,'Test','[\"A\",\"B\"]') returning *", [sid,type])).rows[0] }
    async function repeat(q, request=uuid(), sid=session) { return (await db.query('select repeat_assignment($1,$2,$3) q',[sid,q.id,request])).rows[0].q }
    async function read(q) { return (await db.query('select assignment_progress($1,$2) p',[session,q.id])).rows[0].p }
    const q = await question('multiple_choice')
    assert.equal((await read(q)).expectedIds.length, 2)
    await db.query('insert into answers(session_id,question_id,participant_id,participant_name,answer_value) values ($1,$2,$3,\'A\',\'A\')',[session,q.id,a])
    await db.query("insert into participants(id,session_id,name,device_id) values ($1,$2,'Late','late')",[late,session])
    assert.equal((await read(q)).expectedIds.length, 3)
    await db.query("update participants set last_seen_at=now()-interval '5 minutes' where id=$1",[b])
    assert.equal((await read(q)).expectedIds.length, 3, 'Going offline must not erase missing work')
    const request=uuid(), fresh=await repeat(q,request)
    assert.notEqual(fresh.id,q.id); assert.equal(fresh.repeat_root_id,q.id); assert.equal(fresh.repeat_number,2)
    assert.equal((await repeat(q,request)).id,fresh.id, 'Duplicate requests must not create extra rounds')
    assert.equal((await read(fresh)).submittedIds.length,0)
    assert.equal((await db.query('select * from answers where question_id=$1',[q.id])).rows.length,1)
    await assert.rejects(repeat(q,uuid(),other),/找不到/)
    for (const type of ['poll','rating','true_false','short_answer','pronunciation','oral_response','file_upload','drawing','hotspot','ordering','matching','board','send_screen']) {
      const source=await question(type), next=await repeat(source)
      assert.equal(next.type,type); assert.equal(next.status,'active'); assert.equal(next.answer_round,1)
    }
    const board = await question('board')
    const poll = await question('poll')
    const newBoard = await repeat(board)
    const statuses = async (...questions) => Promise.all(questions.map(async ({ id }) =>
      (await db.query('select status from questions where id=$1', [id])).rows[0].status))
    assert.deepEqual(await statuses(board, poll, newBoard), ['active', 'stopped', 'active'])
    await repeat(poll)
    assert.deepEqual(await statuses(board, newBoard), ['active', 'active'])
    const quizQ=await question('custom_quiz')
    const quiz=(await db.query("insert into quizzes(session_id,question_id,title,direction,requested_type) values ($1,$2,'Quiz','English','multiple_choice') returning id",[session,quizQ.id])).rows[0]
    const item=(await db.query("insert into quiz_items(quiz_id,position,type,prompt_text,points) values ($1,1,'multiple_choice','Question?',100) returning id",[quiz.id])).rows[0]
    await db.query("insert into quiz_item_keys(item_id,accepted_answers) values ($1,array['A'])",[item.id])
    const quizNew=await repeat(quizQ)
    assert.equal((await db.query('select count(*) n from quiz_items i join quizzes q on q.id=i.quiz_id join quiz_item_keys k on k.item_id=i.id where q.question_id=$1',[quizNew.id])).rows[0].n,1)
    assert.equal((await db.query("select has_function_privilege('anon','public.repeat_assignment(uuid,uuid,uuid)','EXECUTE') allowed")).rows[0].allowed,false)

    const written = (await db.query("insert into questions(session_id,type,status,written_grading) values ($1,'short_answer','draft',true) returning id", [session])).rows[0]
    await db.query("select publish_written_question($1,$2,'private rubric','private reference')", [session, written.id])
    async function submitWritten(q, student, round, text) {
      return (await db.query('select submit_written_answer($1,$2,$3,$4,$5) result', [session, q.id, student, round, text])).rows[0].result
    }
    const submission = await submitWritten(written, a, 1, 'original answer')
    assert.equal(submission.created, true)
    assert.equal((await db.query('select status from written_answer_grades where answer_id=$1', [submission.answer.id])).rows[0].status, 'pending')
    assert.equal(await submitWritten(written, b, 2, 'wrong round'), null)
    const duplicate = await submitWritten(written, a, 1, 'changed answer')
    assert.equal(duplicate.created, false)
    assert.equal(duplicate.answer.answer_text, 'original answer')
    await db.query("update questions set answer_seconds=5,started_at=now()-interval '20 seconds' where id=$1", [written.id])
    assert.equal(await submitWritten(written, b, 1, 'late answer'), null)
    const writtenRepeat = await repeat(written)
    assert.equal((await db.query('select rubric from written_question_keys where question_id=$1', [writtenRepeat.id])).rows[0].rubric, 'private rubric')
    assert.equal(await submitWritten(written, b, 1, 'stopped answer'), null)
    await db.exec(`
      grant select on public.questions to anon;
      grant insert on public.answers to anon;
      alter table public.answers enable row level security;
      create policy test_answer_insert on public.answers for insert to anon with check (true);
      set role anon;
    `)
    await assert.rejects(db.query("select * from written_answer_grades"), /permission denied/)
    await assert.rejects(db.query("select * from written_question_keys"), /permission denied/)
    await assert.rejects(submitWritten(writtenRepeat, b, 1, 'direct RPC'), /permission denied/)
    const rawInsert = "insert into answers(session_id,question_id,participant_id,participant_name,answer_text) values ($1,$2,$3,'B','direct insert')"
    await assert.rejects(db.query(rawInsert, [session,writtenRepeat.id,b]), /row-level security/)
    await db.query(rawInsert, [session,q.id,b])
    await db.exec('reset role')

    const boardPolicy = schema.slice(
      schema.indexOf('drop policy if exists "read a revealed board"'),
      schema.indexOf('drop policy if exists "read reactions on a revealed board"'),
    )
    await db.exec(`
      alter table public.board_posts enable row level security;
      grant select on public.questions, public.sessions, public.participants to anon;
      grant select, insert on public.board_posts to anon;
    ${boardPolicy}`)
    const oldPoll = await question('poll', other)
    const firstBoard = await question('board', other)
    await db.query("update questions set board_formats=array['text'], board_revealed_at=now() where id=$1", [firstBoard.id])
    const secondBoard = await repeat(firstBoard, uuid(), other)
    const nextPoll = await repeat(oldPoll, uuid(), other)
    assert.deepEqual(await statuses(oldPoll, firstBoard, secondBoard, nextPoll), ['stopped', 'active', 'active', 'active'])
    const writer = uuid(), replier = uuid()
    await db.query("insert into participants(id,session_id,name,device_id) values ($1,$3,'Writer','writer'),($2,$3,'Replier','replier')", [writer, replier, other])
    const post = (board, parent = null) => db.query(`
      insert into board_posts(id,session_id,question_id,participant_id,participant_name,kind,body,reply_to)
      values ($1,$2,$3,$4,$5,'text',$6,$7)
    `, [uuid(), other, board.id, parent ? replier : writer, parent ? 'Replier' : 'Writer', parent ? 'Reply' : 'Post', parent])
    async function postAndReply(board) {
      const card = uuid()
      await db.query(`
        insert into board_posts(id,session_id,question_id,participant_id,participant_name,kind,body)
        values ($1,$2,$3,$4,'Writer','text','Post')
      `, [card, other, board.id, writer])
      await post(board, card)
      return card
    }
    await db.exec('set role anon')
    const firstCard = await postAndReply(firstBoard)
    const secondCard = await postAndReply(secondBoard)
    await db.exec('reset role')
    await db.query("update questions set status='stopped', stopped_at=now() where id=$1", [firstBoard.id])
    await db.exec('set role anon')
    await assert.rejects(post(firstBoard), /row-level security/)
    await assert.rejects(post(firstBoard, firstCard), /row-level security/)
    await postAndReply(secondBoard)
    await db.exec('reset role')
    await db.query("update sessions set status='ended', current_question_id=null where id=$1", [other])
    await db.exec('set role anon')
    await assert.rejects(post(secondBoard), /row-level security/)
    await assert.rejects(post(secondBoard, secondCard), /row-level security/)
    const { rows: cards } = await db.query('select question_id, count(*)::int as count from board_posts where session_id=$1 group by question_id', [other])
    assert.deepEqual(Object.fromEntries(cards.map(row => [row.question_id, row.count])), { [firstBoard.id]: 2, [secondBoard.id]: 4 })
    await db.exec('reset role')
    const groupPoll = await question('poll')
    await db.query("update questions set target_participant_ids=array[$2::uuid] where id=$1", [groupPoll.id, a])
    await db.query("update participants set last_seen_at=now()-interval '1 day' where id=$1", [a])
    assert.deepEqual((await read(groupPoll)).expectedIds, [a], 'Offline assigned learners count, online outsiders do not')
    const repeatedGroupPoll = await repeat(groupPoll)
    assert.deepEqual(repeatedGroupPoll.target_participant_ids, [a])
    assert.deepEqual((await read(repeatedGroupPoll)).expectedIds, [a])
    const testToken = 'assigned-participant-token'
    await db.query('insert into participant_session_keys(participant_id,token_hash) values ($1,$2)',
      [a,createHash('sha256').update(testToken).digest('hex')])
    await db.exec('set role anon')
    await assert.rejects(db.query(rawInsert, [session, repeatedGroupPoll.id, b]), /row-level security/)
    const groupAnswer = "insert into answers(session_id,question_id,participant_id,participant_name,answer_value) values ($1,$2,$3,'A','A')"
    await assert.rejects(db.query(groupAnswer, [session,repeatedGroupPoll.id,a]), /row-level security/)
    await db.query("select set_config('request.headers',$1,false)", [JSON.stringify({ 'x-interact-participant-token': testToken })])
    await db.query(groupAnswer, [session,repeatedGroupPoll.id,a])
    await db.exec('reset role')
    assert.deepEqual((await read(repeatedGroupPoll)).submittedIds, [a])

    const groupBoard = await question('board')
    await db.query("update questions set target_participant_ids=array[$2::uuid], board_formats=array['text'], board_revealed_at=now() where id=$1", [groupBoard.id,a])
    const groupedCard = async (person, name, parent = null, id = uuid()) => db.query(
      "insert into board_posts(id,session_id,question_id,participant_id,participant_name,kind,body,reply_to) values ($1,$2,$3,$4,$5,'text','Group post',$6)",
      [id,session,groupBoard.id,person,name,parent],
    )
    await db.exec('set role anon')
    const rootCard = uuid()
    await groupedCard(a,'A',null,rootCard)
    await groupedCard(a,'A',rootCard)
    await assert.rejects(groupedCard(b,'B'), /row-level security/)
    await assert.rejects(groupedCard(b,'B',rootCard), /row-level security/)
    assert.equal((await db.query('select count(*)::int n from board_posts where question_id=$1',[groupBoard.id])).rows[0].n,0)
    await db.exec('reset role')
    assert.equal((await db.query('select count(*)::int n from board_posts where question_id=$1',[groupBoard.id])).rows[0].n,2)
    const boardEvents = (await db.query('select payload,event,topic from test_broadcasts')).rows
    assert.deepEqual(boardEvents, Array.from({length:2}, () => ({payload:{}, event:'refresh', topic:`group-board:${groupBoard.id}`})))
    const groupedWritten = await question('short_answer')
    await db.query("update questions set written_grading=true, target_participant_ids=array[$2::uuid] where id=$1",[groupedWritten.id,a])
    assert.equal(await submitWritten(groupedWritten, b, 1, 'Unassigned answer'), null)
    assert.equal((await submitWritten(groupedWritten, a, 1, 'Assigned answer')).created,true)
    console.log('PASS: group assignment membership, offline denominator, preserved repeat scope, and grouped board posting and reading rules')
    await db.exec(groupsSql)
    await db.exec(groupsSql)
    async function change(operation, input = {}, actor = null) {
      return (await db.query('select change_classroom_groups($1,$2,$3,$4) state',
        [session, actor, operation, JSON.stringify(input)])).rows[0].state
    }
    const generated = await change('generate', { groups: [{ name: '章魚隊', icon: '🐙' }, { name: '企鵝隊', icon: '🐧' }] })
    assert.equal(generated.groups.length, 2)
    const [octopus, penguin] = generated.groups
    const opened = await change('open', { allowCustom: true })
    const round = opened.round
    await change('choose', { round, name: ' Ｔｅａｍ  A ' }, a)
    const joined = await change('choose', { round, name: 'team a' }, b)
    assert.equal(joined.members[a], joined.members[b], 'Equivalent custom names form one group')
    assert.equal(joined.groups.length, 3)
    const picked = await change('choose', { round, id: octopus.id }, late)
    assert.equal(picked.members[late], octopus.id)
    const moved = await change('assign', { id: penguin.id, participantId: a })
    assert.equal(moved.members[a], penguin.id)
    assert.equal((await change('choose', { round, id: octopus.id }, a)).members[a], penguin.id, 'A retry cannot undo the teacher move')
    const renamed = await change('rename', { id: penguin.id, name: '新組名' })
    assert.equal(renamed.members[a], penguin.id)
    assert.equal(renamed.groups.find(group => group.id === penguin.id).icon, '🐧')
    await assert.rejects(change('remove'), /找不到/)
    await change('close')
    await assert.rejects(change('choose', { round, id: octopus.id }, b), /已結束/)
    await db.exec('set role anon')
    await assert.rejects(change('open'), /permission denied/)
    await db.exec('reset role')
    assert.ok((await db.query('select classroom_group_revision from sessions where id=$1', [session])).rows[0].classroom_group_revision > 0)
    await db.close()
    console.log('PASS: two boards accept posts and replies after a new poll, individual stop and course end prevent writes, existing discussions remain readable')
    console.log('PASS: real Postgres fresh attempts for all response types, quiz/key cloning, preserved answers, duplicate protection, session isolation and audience/offline counts')
    console.log('PASS: written grading publishes and queues atomically, protects keys and grades, preserves original answers and rejects late submissions')
  }
  console.log('PASS: repeat icons on current/history activities, latest-attempt scoring, pending counter and presenter-only backend')
}
main().catch(error => { console.error(error); process.exitCode=1 })
