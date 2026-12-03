import { buzzerWinsFrom, participationRows } from './participation'
import type { ParticipationPost, ParticipationQuiz, ParticipationUpload } from './participation'
import { requireSupabase } from './supabase'
import { getPresenterToken } from './presenterAuth'
import { edgeFunctionErrorMessage } from './functionErrors'
import type { Answer, Message, Participant, ParticipantPoint, Question, SessionEvent } from '../types'

async function readScoreRows<T>(query: (start: number, end: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = []
  const pageSize = 500
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await query(start, start + pageSize - 1)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < pageSize) return rows
  }
}

export async function loadClassroomGroupScores(sessionId: string, participants: Participant[]) {
  const supabase = requireSupabase()
  const presenterToken = getPresenterToken(sessionId)
  if (!presenterToken) throw new Error('找不到教師權限。')
  const invoke = (action: string) => supabase.functions.invoke('presenter-action', { body: { action, sessionId, presenterToken } })
  const [questions, answers, messages, events, points, records] = await Promise.all([
    readScoreRows<Question>((start, end) => supabase.from('questions').select('*').eq('session_id', sessionId).order('created_at').order('id').range(start, end)),
    readScoreRows<Answer>((start, end) => supabase.from('answers').select('*').eq('session_id', sessionId).order('id').range(start, end)),
    readScoreRows<Message>((start, end) => supabase.from('messages').select('*').eq('session_id', sessionId).order('id').range(start, end)),
    readScoreRows<SessionEvent>((start, end) => supabase.from('session_events').select('*').eq('session_id', sessionId).eq('event_type', 'buzzer').order('id').range(start, end)),
    readScoreRows<ParticipantPoint>((start, end) => supabase.from('participant_points').select('*').eq('session_id', sessionId).order('id').range(start, end)),
    invoke('get_group_score_records'),
  ])
  if (records.error) throw new Error(await edgeFunctionErrorMessage(records.error, '無法讀取本場分數。'))
  const { attempts, uploads, posts } = records.data as {
    attempts: ParticipationQuiz[]; uploads: ParticipationUpload[]; posts: ParticipationPost[]
  }
  const totals = new Map<string, number>()
  for (const award of points) {
    totals.set(award.participant_id, (totals.get(award.participant_id) || 0) + award.points)
  }
  const graded = new Set(attempts.filter(attempt => attempt.status === 'graded').map(attempt => attempt.participant_id))
  return participationRows({
    participants, questions, answers, messages, quizAttempts: attempts,
    buzzerWins: buzzerWinsFrom(events),
    uploadMarks: uploads, boardPosts: posts,
  }).map(row => {
    const bonus = totals.get(row.participant.id)
    const scored = bonus !== undefined || row.score > 0 || row.answerCount > 0 || row.messageCount > 0 ||
      row.replyCount > 0 || row.buzzerWins > 0 || row.uploadScore !== null ||
      graded.has(row.participant.id)
    return { id: row.participant.id, score: scored ? row.score + (bonus || 0) : null }
  })
}
