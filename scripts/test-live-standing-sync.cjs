const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const compile = file => ts.transpile(fs.readFileSync(file, 'utf8'), { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 })
const flush = async () => { for (let i = 0; i < 35; i++) await Promise.resolve() }

function clock() {
  let now = Date.parse('2026-10-09T06:00:00Z')
  let id = 0
  const timers = new Map()
  class TestDate extends Date { static now() { return now } }
  const globals = {
    Date: TestDate,
    setTimeout: (fn, delay) => { timers.set(++id, { fn, due: now + delay }); return id },
    clearTimeout: handle => timers.delete(handle),
  }
  return { globals, timers, async tick(ms) {
    const end = now + ms
    for (;;) {
      const next = [...timers].filter(([, item]) => item.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
      if (!next) break
      now = next[1].due; timers.delete(next[0]); next[1].fn(); await flush()
    }
    now = end; await flush()
  } }
}

function load(file, globals = {}) {
  const context = { exports: {}, require: name => name === './repeatScoring' ? load('src/lib/repeatScoring.ts', globals) : require(name), ...globals }
  vm.runInNewContext(compile(file), context)
  return context.exports
}

async function main() {
  const { groupStandings } = load('src/lib/classroomGroups.ts')
  const groupState = { groups: ['a', 'b', 'c', 'empty'].map(id => ({ id })),
    members: { high: 'a', offline: 'a', mid: 'b', low: 'c' } }
  const ranks = groupStandings(groupState, [
    { id: 'high', score: 100 }, { id: 'offline', score: 0 }, { id: 'mid', score: 50 }, { id: 'low', score: 25 },
  ])
  assert.deepEqual(Array.from(ranks, ([id, row]) => [id, row.average, row.rank, row.total]), [
    ['a', 50, 1, 3], ['b', 50, 1, 3], ['c', 25, 3, 3],
  ])
  const time = clock()
  const helpers = load('src/lib/realtimeSnapshot.ts', time.globals)
  const cache = helpers.createRealtimeSnapshot()
  cache.replace({ participants: [{ id: 'p', hand_raised_at: 'raised' }], participant_points: [{ id: 'award', points: 1 }] })
  cache.begin()
  cache.update('participants', { eventType: 'UPDATE', new: { id: 'p', hand_raised_at: null }, old: {} })
  cache.update('participant_points', { eventType: 'DELETE', new: {}, old: { id: 'award' } })
  cache.replace({ participants: [{ id: 'p', hand_raised_at: 'raised' }], participant_points: [{ id: 'award', points: 1 }] })
  assert.equal(cache.rows('participants')[0].hand_raised_at, null, 'old HTTP response cannot raise a lowered hand')
  assert.equal(cache.rows('participant_points').length, 0, 'deleted points must not reappear')
  cache.update('participants', { eventType: 'UPDATE', new: { id: 'p', hand_raised_at: null }, old: {} })
  assert.equal(cache.rows('participants').length, 1, 'duplicate events must not duplicate rows')

  const guard = helpers.createRevisionGuard()
  const started = guard.current(); guard.changed()
  assert.equal(guard.accepts(started), false, 'old heartbeat, mutation or snapshot cannot overwrite newer realtime')

  let calls = 0; let active = 0; let max = 0; let finish
  const batch = helpers.createBatchedRefresh(() => {
    calls++; active++; max = Math.max(max, active)
    return new Promise(resolve => { finish = () => { active--; resolve() } })
  })
  for (let i = 0; i < 145; i++) batch.request()
  await time.tick(350)
  assert.equal(calls, 1, '145 simultaneous requests coalesce into one update')
  for (let i = 0; i < 145; i++) batch.request()
  await time.tick(5000)
  assert.equal(calls, 1, 'a slow response cannot spawn parallel refreshes')
  finish(); await flush(); await time.tick(350)
  assert.equal(calls, 2); assert.equal(max, 1)
  batch.stop(); finish(); await flush(); await time.tick(2000)
  assert.equal(calls, 2, 'cleanup cancels queued work')

  const hookClock = clock()
  const snapshots = load('src/lib/realtimeSnapshot.ts', hookClock.globals)
  const participation = load('src/lib/participation.ts', hookClock.globals)
  const joinedAt = '2026-10-09T05:00:00Z'
  const learner = { id: 'badge', joined_at: joinedAt, last_seen_at: '2026-10-09T05:59:45Z',
    unfocused_ms: 595_000, focus_streak_ms: 600_000 }
  const finished = [1, 2, 3].map(i => ({ id: `badge-${i}`, type: 'poll', status: 'stopped' }))
  const answered = finished.map((question, i) => ({ question_id: question.id, participant_id: learner.id,
    is_correct: null, submitted_at: `2026-10-09T05:59:0${i}Z` }))
  const badgeInput = { participants: [learner], questions: finished, answers: answered, messages: [], quizAttempts: [] }
  const beforeDispatch = participation.participationRows(badgeInput)[0]
  assert(beforeDispatch.badges.some(badge => badge.key === 'perfect'))
  assert(beforeDispatch.badges.some(badge => badge.key === 'focused'))
  const justDispatched = { id: 'new', type: 'poll', status: 'active' }
  const duringQuestion = participation.participationRows({ ...badgeInput, questions: [...finished, justDispatched] })[0]
  assert.equal(duringQuestion.score, beforeDispatch.score, 'A just-dispatched unanswered question must not remove an earned badge')
  const afterHeartbeat = participation.participationRows({ ...badgeInput,
    participants: [{ ...learner, last_seen_at: '2026-10-09T06:00:00Z' }] })[0]
  assert.equal(afterHeartbeat.score, beforeDispatch.score, 'A normal heartbeat must not change points near the absence threshold')
  const afterClass = participation.participationRows({ ...badgeInput, endedAt: '2026-10-09T06:00:00Z' })[0]
  assert(!afterClass.badges.some(badge => badge.key === 'focused'), 'Confirmed end-of-class absence is included in final scoring')
  const ungradedSurvey = { id: 'survey', type: 'custom_quiz', status: 'stopped' }
  const surveyMarker = { question_id: 'survey', participant_id: learner.id, answer_text: '[問卷已送出]',
    is_correct: null, submitted_at: '2026-10-09T05:59:10Z' }
  assert.equal(participation.participationRows({ ...badgeInput, questions: [...finished, ungradedSurvey],
    answers: [...answered, surveyMarker] })[0].score, beforeDispatch.score, 'Survey submission must not earn temporary points while quiz data refreshes')
  const db = {
    participants: Array.from({ length: 145 }, (_, i) => ({ id: `p${i}`, session_id: 'class', name: `test${i}`, joined_at: '2026-10-09T06:00:00Z', last_seen_at: '2026-10-09T06:00:00Z', hand_raised_at: null })),
    questions: [{ id: 'q', session_id: 'class', type: 'multiple_choice', status: 'active' }],
    answers: [], messages: [], session_events: [], participant_points: [],
  }
  const bindings = []; const sent = []; const cleanups = []; const intervals = []; const listeners = new Map()
  let quizAttempts = []
  let audioMarks = []
  let reads = 0; let privateReads = 0; let failReads = false; let failPrivate = false; let subscribed; let sendStatus = 'ok'
  const channel = {
    on(type, filter, callback) { bindings.push({ type, filter, callback }); return this },
    subscribe(callback) { subscribed = callback; callback('SUBSCRIBED'); return this },
    async send(message) { sent.push(message); return sendStatus },
  }
  const client = {
    channel: (_topic, options) => { assert.equal(options?.config?.broadcast?.ack, true, 'Score broadcasts require server acknowledgement'); return channel }, removeChannel: () => {},
    from(table) {
      reads++
      const query = { select() { return this }, eq() { return this }, order() { return this },
        range(start, end) { return Promise.resolve({ data: db[table].slice(start, end + 1), error: failReads ? new Error('offline fixture') : null }) } }
      return query
    },
    functions: { async invoke(_name, options) {
      privateReads++
      const action = options.body.action
      if (failPrivate) return { data: null, error: new Error('private source unavailable') }
      return { data: action.includes('quiz') ? { attempts: quizAttempts } : action.includes('board') ? { posts: [] } : { responses: action.includes('audio') ? audioMarks : [] }, error: null }
    } },
  }
  const api = load('src/lib/standings.ts', {
    ...hookClock.globals,
    navigator: { onLine: true },
    window: { ...hookClock.globals, setInterval: fn => { intervals.push(fn); return intervals.length }, clearInterval: () => {},
      addEventListener: (event, fn) => listeners.set(event, fn), removeEventListener: event => listeners.delete(event) },
    require: name => name === 'react' ? { useRef: current => ({ current }), useCallback: fn => fn, useState: () => [null, () => {}], useEffect: fn => { const cleanup = fn(); if (cleanup) cleanups.push(cleanup) } }
      : name.includes('classroomGroups') ? load('src/lib/classroomGroups.ts') : name.includes('participation') ? participation : name.includes('presenterAuth') ? { getReportCredentials: () => ({ sessionId: 'class', presenterToken: 'fixture' }) }
      : name.includes('realtimeSnapshot') ? snapshots : name.includes('diagnostics') ? { logDiagnostic() {} } : { requireSupabase: () => client },
  })
  api.useStandingsBroadcast('class', 'presence', {
    groups: [{id:'a'},{id:'b'}], members:{p0:'a',p1:'a',p2:'b'},
  })
  await hookClock.tick(350); await hookClock.tick(1000)
  assert.equal(reads, 6); assert.equal(privateReads, 4)
  const initialScore = sent.at(-1).payload.rows.find(row => row.id === 'p0').score
  const emit = (table, eventType, row) => bindings.find(binding => binding.type === 'postgres_changes' && binding.filter.table === table).callback({ eventType, new: eventType === 'DELETE' ? {} : row, old: eventType === 'DELETE' ? row : {} })
  for (let i = 0; i < 145; i++) {
    const row = { id: `award${i}`, session_id: 'class', participant_id: `p${i}`, points: 1 }
    db.participant_points.push(row); emit('participant_points', 'INSERT', row)
  }
  const sentBefore = sent.length
  await hookClock.tick(1000)
  assert.equal(sent.length, sentBefore + 1)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, initialScore + 1)
  const groupsAfterAward = sent.at(-1).payload.rows
  assert.equal(groupsAfterAward.find(row => row.id === 'p0').group.average,
    (groupsAfterAward.find(row => row.id === 'p0').score + groupsAfterAward.find(row => row.id === 'p1').score) / 2)
  assert.equal(groupsAfterAward.find(row => row.id === 'p0').group.total, 2)
  assert.equal(groupsAfterAward.find(row => row.id === 'p3').group, undefined)
  assert.equal(reads, 6, 'awarding the whole class must do zero extra database reads')
  assert.equal(privateReads, 4)
  const beforeUnchanged = sent.length
  emit('participants', 'UPDATE', db.participants[0])
  await hookClock.tick(1000)
  assert.equal(sent.length, beforeUnchanged, 'unchanged scores must not broadcast on every heartbeat')
  emit('participant_points', 'DELETE', db.participant_points.shift())
  await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, initialScore)
  emit('messages', 'INSERT', { id: 'message', session_id: 'class', participant_id: 'p0' })
  await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, initialScore + 2)
  assert.equal(reads, 6)
  bindings.find(binding => binding.type === 'broadcast' && binding.filter.event === 'score_sources_changed').callback({ payload: { source: 'quiz' } })
  await hookClock.tick(1000)
  assert.equal(privateReads, 5, 'answer-key corrections reload only the private quiz source')
  assert.equal(reads, 6)
  failReads = true
  const beforeFailure = sent.length
  intervals[0](); await hookClock.tick(1000)
  assert.equal(sent.length, beforeFailure, 'failed reads must retain last good scores, not broadcast zeros')
  failReads = false
  subscribed('SUBSCRIBED'); await hookClock.tick(1000)
  assert.equal(sent.length, beforeFailure + 1, 'reconnect must immediately reconcile')
  failPrivate = true
  intervals[0](); await hookClock.tick(1000)
  const beforePrivateFailure = sent.at(-1).payload.rows.find(row => row.id === 'p0').score
  const delayedMessage = { id: 'message-during-private-failure', session_id: 'class', participant_id: 'p0' }
  db.messages.push(delayedMessage); emit('messages', 'INSERT', delayedMessage)
  await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, beforePrivateFailure + 2,
    'A failed quiz/upload/board read must not suppress live danmaku points')
  const privateReadsDuringFailure = privateReads
  for (let i = 0; i < 4; i++) {
    const row = { id: `more-message-${i}`, session_id: 'class', participant_id: 'p0' }
    db.messages.push(row); emit('messages', 'INSERT', row)
  }
  await hookClock.tick(1000)
  assert.equal(privateReads, privateReadsDuringFailure, 'Live messages must not hammer failed private endpoints')
  const rosterScore = participation.participationRows({ participants: db.participants, questions: db.questions, answers: [], messages: db.messages, quizAttempts: [], endedAt: null })[0].score
  assert(rosterScore > beforePrivateFailure, 'Messages and their badge must increase the roster score')
  const actualStandingPayload = sent.at(-1).payload
  assert.equal(actualStandingPayload.rows.find(row => row.id === 'p0').score, rosterScore)
  failPrivate = false
  await hookClock.tick(5000)
  assert(privateReads > privateReadsDuringFailure, 'Private sources recover in the background without needing a new message')
  quizAttempts = [{ id: 'graded', participant_id: 'p0', status: 'graded', total_score: 100, max_score: 100 }]
  bindings.find(binding => binding.filter.event === 'score_sources_changed').callback({ payload: { source: 'quiz' } })
  await hookClock.tick(1000)
  const withPrivateScore = sent.at(-1).payload.rows.find(row => row.id === 'p0').score
  assert(withPrivateScore > rosterScore, 'A graded quiz must add its participation and grading points')
  failPrivate = true; intervals[0](); await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, withPrivateScore,
    'Failed private reads must retain an already awarded quiz score, not erase it')
  failPrivate = false; await hookClock.tick(5000)
  audioMarks = [{ question_id: 'spoken', participant_id: 'p0', submitted_at: '2026-10-09T06:00:01Z', score: 80, analysis_status: 'success' }]
  const scoresChanged = bindings.find(binding => binding.filter.event === 'score_sources_changed').callback
  scoresChanged({ payload: { source: 'audio' } })
  await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, withPrivateScore + 16,
    'A manual audio score must add its weighted points without a separate answers event')
  const withAudioScore = sent.at(-1).payload.rows.find(row => row.id === 'p0').score
  const hotspot = { id: 'hotspot', session_id: 'class', type: 'hotspot', status: 'active', hotspot_live: true }
  db.questions.push(hotspot)
  db.answers.push(...['p0', 'p1'].map(participant_id => ({ id: 'pin-' + participant_id, participant_id,
    session_id: 'class', question_id: hotspot.id, round: 1, hotspot_score: 2, is_correct: null, submitted_at: '2026-10-09T06:00:02Z' })))
  const beforeHotspot = sent.at(-1).payload.rows.find(row => row.id === 'p1').score
  scoresChanged({ payload: { source: 'hotspot' } })
  await hookClock.tick(1000)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score, withAudioScore + 2)
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p1').score, beforeHotspot + 2)
  sendStatus = 'timed out'
  const transportMessage = { id: 'transport-retry', session_id: 'class', participant_id: 'p0' }
  db.messages.push(transportMessage); emit('messages', 'INSERT', transportMessage)
  await hookClock.tick(1000)
  const failedSendCount = sent.length
  sendStatus = 'ok'
  await hookClock.tick(1600)
  assert(sent.length > failedSendCount, 'A failed score send retries without waiting for the next student action')
  db.participant_points = Array.from({ length: 1001 }, (_, index) => ({
    id: `long-class-${index}`, participant_id: index === 1000 ? 'p0' : 'p1', points: 1,
  }))
  const beforeLongRefresh = reads
  intervals[0]()
  await hookClock.tick(2000)
  assert.equal(reads, beforeLongRefresh + 8, 'A 1,001-row score source must use three pages')
  assert.equal(sent.at(-1).payload.rows.find(row => row.id === 'p0').score,
    withAudioScore + 5, 'The last-page award must survive reconciliation')
  cleanups.forEach(cleanup => cleanup())
  assert.equal(listeners.size, 0)

  const ownBindings = []; const ownUpdates = []; let handSyncs = 0
  const ownApi = load('src/lib/standings.ts', {
    require: name => name === 'react' ? { useState: () => [null, row => ownUpdates.push(row)], useRef: current => ({ current }), useEffect: fn => fn() }
      : { requireSupabase: () => ({ channel: () => ({ on(type, filter, callback) { ownBindings.push({ type, filter, callback }); return this }, subscribe() {} }), removeChannel() {} }) },
  })
  ownApi.useMyStanding('class', 'p0', () => handSyncs++)
  const scores = ownBindings.find(binding => binding.filter.event === 'standings').callback
  scores({ payload: actualStandingPayload })
  assert.equal(ownUpdates.at(-1).row.score, rosterScore, 'Actual presenter payload must reach the student standing hook')
  scores({ payload: { sentAt: Date.now() + 300, rows: [{ id: 'another-student', score: 40, badges: [] }] } })
  assert.equal(ownUpdates.length, 1, 'A partial broadcast cannot clear the current score')
  scores({ payload: { sentAt: Date.now() + 200, rows: [{ id: 'p0', score: 12, badges: [] }] } })
  scores({ payload: { sentAt: 100, rows: [{ id: 'p0', score: 3, badges: [] }] } })
  assert.equal(ownUpdates.length, 2, 'out-of-order broadcasts cannot roll back scores')
  const hands = ownBindings.find(binding => binding.filter.event === 'hands_lowered').callback
  hands({ payload: { participantId: 'another-student' } }); assert.equal(handSyncs, 0)
  hands({ payload: { participantId: 'p0' } }); hands({ payload: { participantId: '' } }); assert.equal(handSyncs, 2)

  // Execute the student's real hand mutation, including SDK errors that do
  // not throw and a newer teacher-lowered event while its ACK is in flight.
  const page = fs.readFileSync('src/routes/ParticipantPage.tsx', 'utf8')
  const handStart = page.indexOf('  async function toggleHand()')
  const handEnd = page.indexOf('\n  return (', handStart)
  for (const mode of ['sdk-error', 'newer-realtime']) {
    let resolveRequest
    const revision = helpers.createRevisionGuard()
    const context = { participant: { id: 'p0', hand_raised_at: null }, participantId: 'p0', participantToken: 'fixture', sessionId: 'class', handBusy: false,
      participantRevision: { current: revision }, Date, handMutation: { current: false }, readCache: { current: { invalidate() {} } },
      setHandBusy: value => { context.handBusy = value },
      setParticipant: update => { context.participant = update(context.participant) },
      requireSupabase: () => ({ functions: { invoke: () => new Promise(resolve => { resolveRequest = resolve }) } }),
    }
    vm.createContext(context)
    vm.runInContext(ts.transpile(page.slice(handStart, handEnd), { target: ts.ScriptTarget.ES2022 }), context)
    const pending = context.toggleHand()
    assert.ok(context.participant.hand_raised_at, 'tap updates immediately')
    if (mode === 'sdk-error') resolveRequest({ error: new Error('fixture failure') })
    else {
      revision.changed(); context.participant.hand_raised_at = null
      resolveRequest({ data: { participantState: { id: 'p0', hand_raised_at: 'old-server-ack' } }, error: null })
    }
    await pending
    assert.equal(context.participant.hand_raised_at, null)
    assert.equal(context.handBusy, false)
  }

  const sessionId = '11111111-1111-4111-8111-111111111111'
  const participantId = '22222222-2222-4222-8222-222222222222'
  for (const action of ['heartbeat', 'set_hand']) for (const authorized of [true, false]) {
    let handler; let writes = 0
    const participant = { id: participantId, session_id: sessionId, name: 'fixture', hand_raised_at: null }
    const client = { from(table) {
      const query = { select() { return this }, eq() { return this }, update() { writes++; return this },
        async maybeSingle() { return { data: table === 'participant_session_keys' && authorized ? { participants: participant } : null } },
        async single() { return { data: participant, error: null } },
      }
      return query
    }, async rpc() { writes++; return { error: null } } }
    load('supabase/functions/participant-action/index.ts', { Response, console, Deno: { serve: fn => { handler = fn } },
      require: name => name.includes('/supabase') ? { getAdminClient: () => client, hashParticipantToken: async () => 'fixture-hash' }
        : { corsHeaders: {}, jsonResponse: (body, status = 200) => Response.json(body, { status }), errorDetail: error => String(error) },
    })
    const response = await handler({ method: 'POST', json: async () => ({ action, sessionId, participantId, participantToken: 'x'.repeat(40), raised: false }) })
    assert.equal(response.status, authorized ? 200 : 403)
    if (authorized) assert.equal((await response.json()).participantState.id, participantId)
    else assert.equal(writes, 0, 'invalid participant credentials must never write')
  }

  let removed = 0
  const notifications = []; const deferred = []
  const notifier = load('supabase/functions/_shared/classroom-sync.ts', { console, EdgeRuntime: { waitUntil: task => deferred.push(task) } })
  const notifyingClient = { channel(topic) { return { httpSend: async (event, payload) => notifications.push({ topic, event, payload }) } }, async removeChannel() { removed++ } }
  notifier.notifyHandsLowered(notifyingClient, 'class', 'p0')
  notifier.notifyQuizScoreChanged(notifyingClient, 'class')
  await Promise.all(deferred)
  assert.equal(notifications[0].topic, 'standings:class')
  assert.deepEqual(Object.keys(notifications[0].payload), ['participantId'])
  assert.equal(notifications[1].payload.source, 'quiz')
  assert.equal(removed, 2, 'server notifications must release channels')
  console.log('PASS: 145-student event bursts, immediate cached awards/messages, undo, serial refresh, stale snapshots, reconnect, failed reads and targeted hand sync')
}
main().catch(error => { console.error(error); process.exitCode = 1 })
