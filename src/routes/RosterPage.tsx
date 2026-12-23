import { ManualClassroomGroups } from '../components/ManualClassroomGroups'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { ArrowDownWideNarrow, CircleCheck, ClipboardList, Hand, Link2, Network, Plus, UserMinus, Users, X } from 'lucide-react'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { RosterManager } from '../components/RosterManager'
import { getPresenterToken } from '../lib/presenterAuth'
import { isSupabaseConfigured, requireSupabase } from '../lib/supabase'
import { useSessionPresence } from '../lib/useSessionPresence'
import { buzzerWinsFrom, participationRows } from '../lib/participation'
import { getRoster, getSessionRosterId, matchRoster } from '../lib/classRoster'
import { readScoreRows } from '../lib/realtimeSnapshot'
import type { ClassRoster } from '../lib/classRoster'
import type { ParticipationAudio, ParticipationRow } from '../lib/participation'
import type { Answer, BoardPost, ClassroomGroup, FileResponse, Message, Participant, ParticipantPoint, Question, Session, SessionCustomQuizResults, SessionEvent } from '../types'

const sortModes = ['engagement', 'name', 'joined', 'group'] as const
type SortMode = typeof sortModes[number]

const sortLabels: Record<SortMode, string> = {
  engagement: '參與積極度',
  name: '姓名',
  joined: '加入順序',
  group: '組別',
}

function minutes(ms: number) {
  return Math.round(ms / 60_000)
}

// One line of the window. A class list adds a second kind of line to what used
// to be a straight rendering of the participants table: someone who is on the
// list and has not turned up has no participant row at all, so everything that
// hangs off one has to be optional here.
type RosterRow = {
  key: string
  name: string
  studentNo: string
  unit: string
  group: (ClassroomGroup & { order: number }) | undefined
  // Null for a name on the list that nobody has joined under.
  participation: ParticipationRow | null
  online: boolean
  onRoster: boolean
  points: number
}

// Its own window so the presenter can keep the roster in view while working,
// rather than a panel that covers the controls it sits on.
export function RosterPage() {
  const { sessionId = '' } = useParams()
  const [participants, setParticipants] = useState<Participant[]>([])
  const [questions, setQuestions] = useState<Question[]>([])
  const [answers, setAnswers] = useState<Answer[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  const [points, setPoints] = useState<ParticipantPoint[]>([])
  const [quiz, setQuiz] = useState<SessionCustomQuizResults | null>(null)
  const [boardPosts, setBoardPosts] = useState<BoardPost[]>([])
  // Only for current_question_id: with a board staying open alongside the
  // lesson, the session is the only thing that knows which question the class
  // is actually on.
  const [session, setSession] = useState<Session | null>(null)
  const [uploadMarks, setUploadMarks] = useState<FileResponse[]>([])
  const [audioMarks, setAudioMarks] = useState<ParticipationAudio[]>([])
  const [events, setEvents] = useState<SessionEvent[]>([])
  const [sort, setSort] = useState<SortMode>('engagement')
  const [roster, setRoster] = useState<ClassRoster | null>(null)
  const [groupsOpen, setGroupsOpen] = useState(false)
  const [managerOpen, setManagerOpen] = useState(false)
  const [busyId, setBusyId] = useState('')
  const [pendingRemoval, setPendingRemoval] = useState<{ id: string; name: string } | null>(null)
  const [error, setError] = useState('')
  const { onlineParticipantIds } = useSessionPresence(sessionId, { role: 'presenter' })

  // Read from this computer rather than the database; see lib/classRoster.ts.
  const readRoster = useCallback(() => {
    const rosterId = getSessionRosterId(sessionId)
    setRoster(rosterId ? getRoster(rosterId) : null)
  }, [sessionId])

  useEffect(() => { readRoster() }, [readRoster])

  const load = useCallback(async () => {
    if (!isSupabaseConfigured || !sessionId) return
    const supabase = requireSupabase()
    try {
      const [p, q, a, m, e, pt, s] = await Promise.all([
        readScoreRows<Participant>((start, end) => supabase.from('participants').select('*').eq('session_id', sessionId).order('joined_at').order('id').range(start, end)),
        readScoreRows<Question>((start, end) => supabase.from('questions').select('*').eq('session_id', sessionId).order('created_at').order('id').range(start, end)),
        readScoreRows<Answer>((start, end) => supabase.from('answers').select('*').eq('session_id', sessionId).order('id').range(start, end)),
        readScoreRows<Message>((start, end) => supabase.from('messages').select('*').eq('session_id', sessionId).order('id').range(start, end)),
        readScoreRows<SessionEvent>((start, end) => supabase.from('session_events').select('*').eq('session_id', sessionId).eq('event_type', 'buzzer').order('id').range(start, end)),
        readScoreRows<ParticipantPoint>((start, end) => supabase.from('participant_points').select('*').eq('session_id', sessionId).order('id').range(start, end)),
        supabase.from('sessions').select('*').eq('id', sessionId).maybeSingle(),
      ])
      if (s.error) throw s.error
      setParticipants(p.filter(entry => !entry.removed_at))
      setQuestions(q)
      setAnswers(a)
      setMessages(m)
      setEvents(e)
      setPoints(pt)
      setSession(s.data as Session | null)
    } catch {
      setError('無法更新本場分數，請確認連線與後端部署。')
      return
    }

    // Quiz attempts and marked uploads only come back through the presenter
    // action — file_responses is private to the presenter — and the score
    // would be wrong without them.
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) return
    const [quizResult, uploadResult, audioResult, boardResult] = await Promise.all([
      supabase.functions.invoke('presenter-action', {
        body: { action: 'get_session_custom_quiz_results', sessionId, presenterToken, attemptsOnly: true },
      }),
      supabase.functions.invoke('presenter-action', {
        body: { action: 'get_file_responses', sessionId, presenterToken },
      }),
      supabase.functions.invoke('presenter-action', {
        body: { action: 'get_session_audio_scores', sessionId, presenterToken },
      }),
      supabase.functions.invoke('presenter-action', {
        body: { action: 'get_session_board_posts', sessionId, presenterToken },
      }),
    ])
    if (quizResult.data) setQuiz(quizResult.data as SessionCustomQuizResults)
    if (!audioResult.error && Array.isArray(audioResult.data?.responses)) setAudioMarks(audioResult.data.responses)
    if (!uploadResult.error && Array.isArray(uploadResult.data?.responses)) setUploadMarks(uploadResult.data.responses as FileResponse[])
    if (!boardResult.error && Array.isArray(boardResult.data?.posts)) setBoardPosts(boardResult.data.posts as BoardPost[])
  }, [sessionId])

  // A class of 145 writes last_seen_at 4.8 times a second between them, and
  // every one of those used to pull the whole session back — participants,
  // answers, up to 5000 messages, questions, events, points and board posts —
  // and then recompute participation for everyone. The changed row is already
  // in the payload, so it is applied straight to the list instead.
  const applyParticipant = useCallback((payload: {
    eventType: string
    new: Record<string, unknown>
    old: Record<string, unknown>
  }) => {
    setParticipants((current) => {
      if (payload.eventType === 'DELETE') {
        const goneId = payload.old?.id as string | undefined
        return goneId ? current.filter((entry) => entry.id !== goneId) : current
      }
      const row = payload.new as unknown as Participant
      if (!row?.id || !row.session_id || typeof row.name !== 'string' || !row.joined_at) return current
      // Removing someone is an UPDATE that sets removed_at, and this list is
      // built with those filtered out — so applying the row verbatim would put
      // them straight back.
      if (row.removed_at) return current.filter((entry) => entry.id !== row.id)
      // Appended rather than sorted, for the reason given on the presenter's
      // copy of this: the list is already in joined_at order and the sort read
      // that field off every row to achieve nothing, which is what crashed.
      const at = current.findIndex((entry) => entry.id === row.id)
      if (at < 0) return [...current, row]
      const next = [...current]
      next[at] = row
      return next
    })
  }, [])

  // Answers, points and board posts arrive in bursts — a whole class at once —
  // and they all want the same reload.
  const reloadTimer = useRef<number | null>(null)
  const scheduleLoad = useCallback(() => {
    if (reloadTimer.current !== null) return
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null
      void load()
    }, 400)
  }, [load])

  useEffect(() => {
    void load()
    if (!isSupabaseConfigured || !sessionId) return
    const supabase = requireSupabase()
    const channel = supabase.channel(`roster:${sessionId}`)
    channel.on('postgres_changes', { event: '*', schema: 'public', table: 'participants', filter: `session_id=eq.${sessionId}` }, applyParticipant)
    for (const table of ['answers', 'messages', 'questions', 'session_events', 'participant_points', 'board_posts']) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table, filter: `session_id=eq.${sessionId}` }, scheduleLoad)
    }
    channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${sessionId}` }, scheduleLoad)
    channel.subscribe()
    const scoresChannel = supabase.channel(`standings:${sessionId}`)
      .on('broadcast', { event: 'score_sources_changed' }, scheduleLoad)
      .subscribe()
    // Attention is reported on a heartbeat rather than as a row change, so the
    // figures need a nudge to stay current.
    const timer = window.setInterval(() => void load(), 20_000)
    return () => {
      window.clearInterval(timer)
      if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current)
      void supabase.removeChannel(channel)
      void supabase.removeChannel(scoresChannel)
    }
  }, [applyParticipant, load, scheduleLoad, sessionId])

  const activeQuestion = useMemo(() => {
    const current = session?.current_question_id
      ? questions.find((question) => question.id === session.current_question_id && question.status === 'active')
      : null
    if (current) return current
    // Nothing current, or it has been stopped: fall back to an open question
    // that is not the board, and only then to the board itself.
    const openOnes = questions.filter((question) => question.status === 'active')
    return openOnes.find((question) => question.type !== 'board') || openOnes[0] || null
  }, [questions, session?.current_question_id])

  const pointsByParticipant = useMemo(() => {
    const totals = new Map<string, number>()
    for (const award of points) {
      totals.set(award.participant_id, (totals.get(award.participant_id) || 0) + award.points)
    }
    return totals
  }, [points])

  const groupState = session?.classroom_groups
  const splitDeviceNumbers = useMemo(() => {
    const numbers = new Map<string, number>()
    const counts = new Map<string, number>()
    const separated = participants.filter(participant => participant.identity_separated)
      .sort((a, b) => a.joined_at.localeCompare(b.joined_at) || a.id.localeCompare(b.id))
    for (const participant of separated) {
      const name = participant.name.trim().toLowerCase()
      const number = (counts.get(name) || 0) + 1
      counts.set(name, number)
      numbers.set(participant.id, number)
    }
    return numbers
  }, [participants])

  const rows = useMemo(() => {
    const computed = participationRows({
      endedAt: null,
      participants,
      questions,
      answers,
      messages,
      quizAttempts: quiz?.attempts || [],
      ungradedQuizQuestionIds: quiz?.quizzes?.filter(item => item.graded === false).map(item => item.question_id),
      buzzerWins: buzzerWinsFrom(events),
      uploadMarks,
      audioMarks,
      boardPosts,
    })
    const byParticipantId = new Map(computed.map((row) => [row.participant.id, row]))
    const groupsById = new Map(groupState?.groups.map((group, order) => [group.id, { ...group, order }]))
    const online = (participantId: string | null) => Boolean(participantId) && onlineParticipantIds.includes(participantId as string)

    const toRow = (
      participation: ParticipationRow | null,
      name: string,
      studentNo: string,
      unit: string,
      onRoster: boolean,
      key: string,
    ): RosterRow => ({
      key,
      name,
      studentNo,
      unit,
      group: participation ? groupsById.get(groupState?.members[participation.participant.id] ?? '') : undefined,
      participation,
      online: online(participation?.participant.id || null),
      onRoster,
      points: participation ? pointsByParticipant.get(participation.participant.id) || 0 : 0,
    })

    if (!roster) {
      return computed.map((row) => toRow(row, row.participant.name, '', '', false, row.participant.id))
    }

    const { matches, matchedParticipantIds } = matchRoster(roster.entries, participants)
    // The class list first, in the order the presenter put it in, so a teacher
    // reading down it is reading their own list. The name shown is the one on
    // the list, not the one the student typed — that is the whole point of
    // matching, and the two differ by exactly the spacing being ignored.
    const listed = matches.map(({ entry, participantId }) => toRow(
      participantId ? byParticipantId.get(participantId) || null : null,
      entry.name,
      entry.studentNo,
      entry.unit,
      true,
      entry.id,
    ))
    // Whoever typed something that is not on the list still joined, under what
    // they typed. They are not an error, just not identified.
    const unlisted = computed
      .filter((row) => !matchedParticipantIds.has(row.participant.id))
      .map((row) => toRow(row, row.participant.name, '', '', false, row.participant.id))

    return [...listed, ...unlisted]
  // boardPosts belongs here: the cards arrive from their own call, so a memo
  // that did not watch them left 未作答 wrong until something else happened to
  // change and force a recompute.
  }, [answers, audioMarks, boardPosts, events, groupState, messages, onlineParticipantIds, participants, pointsByParticipant, questions, quiz, roster, uploadMarks])

  const sortedRows = useMemo(() => {
    const scored = rows.some((row) => (row.participation?.score || 0) > 0)
    return [...rows].sort((a, b) => {
      // A raised hand outranks every sort, because it is a question waiting to
      // be taken and a teacher scanning for one should never have to look past
      // the top of the list. Longest wait first among them, which is the order
      // the hands actually went up in.
      const aHand = a.participation?.participant.hand_raised_at || ''
      const bHand = b.participation?.participant.hand_raised_at || ''
      if (Boolean(aHand) !== Boolean(bHand)) return aHand ? -1 : 1
      if (aHand && bHand && aHand !== bHand) return aHand.localeCompare(bHand)
      // Whoever is not here is not actionable, so they sink regardless of sort —
      // and someone on the list who never turned up sinks furthest.
      if (a.online !== b.online) return a.online ? -1 : 1
      if (Boolean(a.participation) !== Boolean(b.participation)) return a.participation ? -1 : 1
      if (sort === 'group') {
        const groupOrder = (a.group?.order ?? Number.MAX_SAFE_INTEGER) - (b.group?.order ?? Number.MAX_SAFE_INTEGER)
        return groupOrder || a.name.localeCompare(b.name, 'zh-Hant')
      }
      if (sort === 'name') return a.name.localeCompare(b.name, 'zh-Hant')
      if (sort === 'joined') {
        const left = a.participation?.participant.joined_at || ''
        const right = b.participation?.participant.joined_at || ''
        return left.localeCompare(right)
      }
      // Before anyone has done anything the scores are all zero and the order
      // would be arbitrary, so fall back to something stable and readable.
      if (!scored) return a.name.localeCompare(b.name, 'zh-Hant')
      return (b.participation?.score || 0) - (a.participation?.score || 0)
    })
  }, [rows, sort])

  const onlineCount = sortedRows.filter((row) => row.online).length
  const raisedCount = sortedRows.filter((row) => row.participation?.participant.hand_raised_at).length
  const joinedCount = participants.length

  const [groupAwards, setGroupAwards] = useState<Record<string, string> | null>(null)
  const awardRequest = useRef<string | null>(null)

  async function callPresenter(body: Record<string, unknown>, failure: string) {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) { setError('這個場次沒有講者操作權限。'); return false }
    try {
      const { data, error: callError } = await requireSupabase().functions.invoke('presenter-action', {
        body: { ...body, sessionId, presenterToken },
      })
      if (callError) throw callError
      if (data?.message && !data?.ok && !data?.point) throw new Error(data.message)
      setError('')
      return true
    } catch (caught) {
      setError(caught instanceof Error && caught.message ? caught.message : failure)
      return false
    }
  }

  async function awardGroups() {
    const awards = Object.fromEntries((groupState?.groups || []).flatMap(group => {
      const value = groupAwards?.[group.id]?.trim()
      return value ? [[group.id, Number(value)]] : []
    }))
    if (!Object.keys(awards).length) { setGroupAwards(null); return }
    awardRequest.current ??= crypto.randomUUID()
    setBusyId('group-awards')
    try {
      if (await callPresenter({ action: 'award_group_points', requestId: awardRequest.current, awards }, '分組加分失敗。')) {
        awardRequest.current = null
        setGroupAwards(null)
        await load()
      }
    } finally {
      setBusyId('')
    }
  }

  async function splitParticipant(participantId: string) {
    setBusyId(participantId)
    try {
      if (await callPresenter({ action: 'split_participant_devices', participantId }, '拆分裝置失敗。')) await load()
    } finally {
      setBusyId('')
    }
  }

  // One hand, or every hand at once when the presenter has finished taking
  // questions. Omitting the id is what means "all of them".
  async function lowerHands(participantId?: string) {
    setBusyId(participantId || 'all')
    if (await callPresenter({ action: 'lower_hands', participantId }, '取消舉手失敗，請再試一次。')) {
      await load()
    }
    setBusyId('')
  }

  async function award(participantId: string) {
    setBusyId(participantId)
    if (await callPresenter({ action: 'award_participant_point', participantId, points: 1 }, '加分失敗，請再試一次。')) {
      await load()
    }
    setBusyId('')
  }

  async function revoke(participantId: string) {
    setBusyId(participantId)
    if (await callPresenter({ action: 'revoke_participant_point', participantId }, '取消加分失敗。')) {
      await load()
    }
    setBusyId('')
  }

  async function removeParticipant() {
    if (!pendingRemoval) return
    const { id } = pendingRemoval
    setBusyId(id)
    if (await callPresenter({ action: 'remove_participant', participantId: id }, '移除失敗，請再試一次。')) {
      await load()
    }
    setBusyId('')
    setPendingRemoval(null)
  }

  function cycleSort() {
    setSort((current) => sortModes[(sortModes.indexOf(current) + 1) % sortModes.length])
  }

  return (
    <main className="roster-window">
      <header className="roster-heading">
        <h1><Users size={17} />線上名單</h1>
        <span className="roster-heading-actions">
          <button aria-label="手動分組" aria-expanded={groupsOpen} className="icon-button ghost-button" title="手動分組" type="button"
            onClick={() => setGroupsOpen(open => !open)}><Network size={18} /></button>
          <button
            aria-label="匯入與編輯學員名單"
            className="icon-button ghost-button"
            title="匯入與編輯名單"
            type="button"
            onClick={() => setManagerOpen(true)}
          >
            <ClipboardList size={18} />
          </button>
          <button
            aria-label="關閉線上名單"
            className="icon-button ghost-button"
            title="關閉"
            type="button"
            onClick={() => window.interactDesktop?.close()}
          >
            <X size={18} />
          </button>
        </span>
      </header>

      <div className="roster-toolbar">
        <span className="roster-count">
          線上 {onlineCount}／已加入 {joinedCount}
          {roster ? `／名單 ${roster.entries.length} 人` : ' 人'}
        </span>
        {raisedCount > 0 && (
          <button
            className="roster-hand is-clear"
            disabled={busyId === 'all'}
            title="全部取消舉手"
            type="button"
            onClick={() => void lowerHands()}
          >
            <Hand size={14} />{raisedCount}
          </button>
        )}
        {!!groupState?.groups.length && (
          <button className="roster-sort" type="button" aria-pressed={groupAwards !== null}
            disabled={busyId === 'group-awards'} onClick={() => setGroupAwards(current => current ? null : {})}>
            <Plus size={14} />分組加分
          </button>
        )}
        <button className="roster-sort" type="button" title="切換排序" onClick={cycleSort}>
          <ArrowDownWideNarrow size={14} />{sortLabels[sort]}
        </button>
      </div>

      {groupsOpen && <ManualClassroomGroups key={sessionId} sessionId={sessionId} participants={participants} onlineIds={onlineParticipantIds}
        state={groupState}
        onUpdate={groups => setSession(current => current ? { ...current, classroom_groups: groups } : current)} />}

      {activeQuestion && (
        <p className="roster-hint">派題中：未作答者以橘色標示</p>
      )}
      {error && <p className="error roster-error">{error}</p>}

      {groupAwards && groupState?.groups.length ? (
        <form onSubmit={event => { event.preventDefault(); void awardGroups() }}>
          <ol className="roster-list">
            {groupState.groups.map(group => (
              <li className="roster-row" key={group.id}>
                <label className="roster-name" htmlFor={'group-award-' + group.id}>{group.icon} {group.name}</label>
                <input className="roster-group-award" id={'group-award-' + group.id} type="number" min={1} max={2147483647}
                  step={1} placeholder="加分" disabled={busyId === 'group-awards'} value={groupAwards[group.id] ?? ''}
                  onChange={event => {
                    awardRequest.current = null
                    setGroupAwards({ ...groupAwards, [group.id]: event.target.value })
                  }} />
              </li>
            ))}
          </ol>
          <div className="modal-actions">
            <button className="roster-sort" type="button" disabled={busyId === 'group-awards'} onClick={() => setGroupAwards(null)}>取消</button>
            <button type="submit" disabled={busyId === 'group-awards'}>確認加分</button>
          </div>
        </form>
      ) : sortedRows.length ? (
        <ol className="roster-list">
          {sortedRows.map((row) => {
            const participation = row.participation
            const pending = Boolean(activeQuestion) && row.online
              && (!activeQuestion?.target_participant_ids || Boolean(participation && activeQuestion.target_participant_ids.includes(participation.participant.id)))
              && !participation?.answeredQuestionIds.has(activeQuestion?.id || '')
            // Away for a stretch rather than a moment between tabs.
            const distracted = row.online && (participation?.awayMs || 0) >= 2 * 60_000
            const classes = ['roster-row']
            if (!participation) classes.push('is-absent')
            else if (!row.online) classes.push('is-offline')
            if (pending) classes.push('is-pending')
            if (distracted) classes.push('is-distracted')
            const busy = busyId === participation?.participant.id
            return (
              <li className={classes.join(' ')} key={row.key}>
                {/* The dot's place is taken by the hand while one is up, so the
                    line reads as "waiting" rather than merely "here", and the
                    same spot is what the presenter taps to answer it. */}
                {participation?.participant.hand_raised_at ? (
                  <button
                    aria-label={`取消 ${row.name} 的舉手`}
                    className="roster-hand"
                    disabled={busy}
                    title="取消舉手"
                    type="button"
                    onClick={() => void lowerHands(participation.participant.id)}
                  >
                    <Hand size={15} />
                  </button>
                ) : (
                  <span className={`roster-dot${row.online ? ' is-online' : ''}`} />
                )}
                <span className="roster-name">
                  {row.name}
                  {participation && splitDeviceNumbers.has(participation.participant.id) && (
                    <span className="roster-tag is-quiet">{splitDeviceNumbers.get(participation.participant.id)}</span>
                  )}
                  {(participation?.participant.device_count ?? 1) > 1 && participation && (
                    <button className="roster-device-link" type="button" disabled={busy}
                      title="已合併多個裝置，按一下拆分" aria-label={'拆分 ' + row.name + ' 的裝置'}
                      onClick={() => void splitParticipant(participation.participant.id)}><Link2 size={15} /></button>
                  )}
                  {row.group && (
                    <span role="img" aria-label={`組別：${row.group.name}`} title={row.group.name}>
                      {row.group.icon}
                    </span>
                  )}
                  {/* A green tick means this line on the class list was claimed by
                      somebody who actually joined — the one thing a teacher is
                      scanning for when they take attendance. */}
                  {row.onRoster && participation && (
                    <CircleCheck aria-label="已加入" className="roster-present" size={14} />
                  )}
                  {participation && participation.badges.length > 0 && (
                    <span className="roster-badges" title={participation.badges.map((badge) => `${badge.label}：${badge.detail}`).join('\n')}>
                      {participation.badges.map((badge) => <span key={badge.key}>{badge.icon}</span>)}
                    </span>
                  )}
                </span>
                <span className="roster-tags">
                  {row.studentNo && <span className="roster-tag is-quiet">{row.studentNo}</span>}
                  {!row.onRoster && roster && <span className="roster-tag is-unlisted">不在名單</span>}
                  {!participation && <span className="roster-tag is-absent">未到</span>}
                  {pending && <span className="roster-tag is-pending">未作答</span>}
                  {distracted && <span className="roster-tag is-distracted">{minutes(participation?.awayMs || 0)} 分</span>}
                </span>

                {/* Nothing below this point applies to a name nobody has joined
                    under: there is no participant to score, credit or remove. */}
                {participation && (
                  <>
                    {/* One number, because pressing + has to move the number the
                        presenter is looking at. The split that matters — earned
                        against awarded — is kept where it can be audited: its own
                        columns in the exported report. */}
                    <span
                      className="roster-score"
                      title={[
                        `作答 ${participation.answerCount}`,
                        `答對 ${participation.correctCount}`,
                        `彈幕 ${participation.messageCount}`,
                        `搶答 ${participation.quickCount}`,
                        participation.audioScore !== null ? `錄音作答 ${participation.audioScore} 分` : '',
                        participation.uploadScore !== null ? `上傳作答 ${participation.uploadScore} 分` : '',
                        row.points > 0 ? `老師加分 +${row.points}` : '',
                      ].filter(Boolean).join('．')}
                    >
                      {participation.score + row.points}
                    </span>
                    {row.points > 0 && (
                      <button
                        className="roster-bonus"
                        disabled={busy}
                        title={`其中 ${row.points} 分是老師加的。點一下取消最後一次加分`}
                        type="button"
                        onClick={() => void revoke(participation.participant.id)}
                      >
                        +{row.points}
                      </button>
                    )}
                    <button
                      aria-label={`給 ${row.name} 加一分`}
                      className="roster-award"
                      disabled={busy}
                      title="加一分"
                      type="button"
                      onClick={() => void award(participation.participant.id)}
                    >
                      <Plus size={14} />
                    </button>
                    <button
                      aria-label={`把 ${row.name} 移出名單`}
                      className="roster-remove"
                      disabled={busy}
                      title="移出名單，讓他重新輸入姓名加入"
                      type="button"
                      onClick={() => setPendingRemoval({ id: participation.participant.id, name: row.name })}
                    >
                      <UserMinus size={14} />
                    </button>
                  </>
                )}
              </li>
            )
          })}
        </ol>
      ) : <p className="muted roster-empty">還沒有學員加入。</p>}

      <RosterManager
        open={managerOpen}
        sessionId={sessionId}
        onChanged={readRoster}
        onClose={() => { setManagerOpen(false); readRoster() }}
      />

      <ConfirmDialog
        busy={Boolean(busyId)}
        confirmLabel="移出名單"
        description={`「${pendingRemoval?.name || ''}」會離開這個場次，之後要重新輸入姓名才能加入。他已經送出的作答與訊息都會保留，也仍然會出現在課後報表裡。`}
        open={Boolean(pendingRemoval)}
        title="要把這位學員移出名單嗎？"
        onCancel={() => setPendingRemoval(null)}
        onConfirm={() => void removeParticipant()}
      />
    </main>
  )
}
