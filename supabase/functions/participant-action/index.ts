import { corsHeaders, jsonResponse, errorDetail } from '../_shared/ai.ts'
import { analyzeAudioResponse, removeRecording } from '../_shared/audio-analysis.ts'
import { surveyOtherNeedsText, surveyOtherOption } from '../_shared/survey-options.ts'
import { gradeCustomQuizAttempt } from '../_shared/custom-quiz.ts'
import { getAdminClient, hashParticipantToken } from '../_shared/supabase.ts'
import { attachBoardUrls, BOARD_BUCKET, boardStoragePrefix } from '../_shared/board.ts'
import { gradeWrittenAnswer, writtenGradeColumns, writtenGradeStatus } from '../_shared/written-assessment.ts'

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void }

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function validUuid(value: unknown) {
  return typeof value === 'string' && uuidPattern.test(value)
}

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024

function storageSafeName(name: string) {
  // Keep the extension: a fully non-ASCII name would otherwise collapse to nothing
  // and the browser would save the download with no extension at all.
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, '').slice(0, 10).toLowerCase() : ''
  const stem = (dot > 0 ? name.slice(0, dot) : name)
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(-60)
  return `${stem || 'file'}${ext ? `.${ext}` : ''}`
}

async function verifyParticipant(
  supabase: ReturnType<typeof getAdminClient>,
  sessionId: string,
  participantId: string,
  participantToken: string,
) {
  if (!validUuid(sessionId) || !validUuid(participantId) || participantToken.length < 32) return null
  const tokenHash = await hashParticipantToken(participantToken)
  const { data: device } = await supabase.from('participant_devices')
    .select('participant_id, participants!inner(id, session_id, name, hand_raised_at, removed_at)')
    .eq('session_id', sessionId).eq('participant_id', participantId).eq('token_hash', tokenHash).maybeSingle()
  if (device?.participants) {
    const participant = device.participants as unknown as { id: string; session_id: string; name: string; hand_raised_at: string | null; removed_at?: string | null }
    return participant.removed_at ? null : participant
  }

  const { data } = await supabase
    .from('participant_session_keys')
    .select('participant_id, participants!inner(id, session_id, name, hand_raised_at, removed_at)')
    .eq('participant_id', participantId)
    .eq('token_hash', tokenHash)
    .eq('participants.session_id', sessionId)
    .maybeSingle()
  const participant = data?.participants as unknown as { id: string; session_id: string; name: string; hand_raised_at: string | null; removed_at?: string | null } | null
  return participant?.removed_at ? null : participant || null
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return jsonResponse({ message: 'Method not allowed.' }, 405)

  let action = ''
  try {
    const input = await req.json()
    action = typeof input.action === 'string' ? input.action : ''
    const supabase = getAdminClient()

    if (action === 'join_session') {
      const reference = typeof input.sessionReference === 'string' ? input.sessionReference.trim() : ''
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : ''
      const deviceId = typeof input.deviceId === 'string' ? input.deviceId.trim().slice(0, 200) : ''
      if (!reference || !name || !deviceId) return jsonResponse({ message: '姓名或場次資料不完整。' }, 400)

      const isId = validUuid(reference)
      const { data: session, error: sessionError } = await supabase
        .from('sessions')
        .select('*')
        .eq(isId ? 'id' : 'code', reference)
        .maybeSingle()
      if (sessionError) throw sessionError
      if (!session) return jsonResponse({ message: '找不到這個場次。' }, 404)
      if (!['active', 'ended'].includes(session.status)) return jsonResponse({ message: '這個場次目前無法加入。' }, 409)

      if (session.status === 'ended') {
        const now = new Date().toISOString()
        return jsonResponse({
          session,
          readOnly: true,
          participant: {
            id: crypto.randomUUID(),
            session_id: session.id,
            name,
            device_id: deviceId,
            joined_at: now,
            last_seen_at: now,
          },
          participantToken: `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', ''),
        })
      }

      const participantToken = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '')
      const { data: participant, error: joinError } = await supabase.rpc('join_classroom_device', {
        target_session: session.id, display_name: name, device: deviceId,
        credential: await hashParticipantToken(participantToken),
      })
      if (joinError) throw joinError
      return jsonResponse({ session, participant, participantToken })
    }

    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
    const participantId = typeof input.participantId === 'string' ? input.participantId : ''
    const participantToken = typeof input.participantToken === 'string' ? input.participantToken : ''

    if (action === 'get_shared_file_download') {
      if (!validUuid(sessionId) || !validUuid(input.fileId)) return jsonResponse({ message: '檔案資料不正確。' }, 400)
      const { data: file, error } = await supabase.from('shared_files').select('storage_bucket, storage_path, name')
        .eq('session_id', sessionId).eq('id', input.fileId).eq('downloadable', true).maybeSingle()
      if (error) throw error
      if (!file) return jsonResponse({ message: '目前無法下載這個檔案。' }, 404)
      const { data, error: signError } = await supabase.storage.from(file.storage_bucket)
        .createSignedUrl(file.storage_path, 60, { download: file.name })
      if (signError) throw signError
      return jsonResponse({ url: data.signedUrl })
    }

    let countUnfocused = true
    if (['sync_device_identity', 'heartbeat'].includes(action) && validUuid(sessionId)
      && validUuid(participantId) && participantToken.length >= 32) {
      const { data: device, error } = await supabase.from('participant_devices')
        .select('participant_id, device_id, participants!inner(removed_at, device_id)')
        .eq('session_id', sessionId).eq('token_hash', await hashParticipantToken(participantToken))
        .maybeSingle()
      if (error) throw error
      const owner = device?.participants as unknown as { device_id: string; removed_at: string | null } | null
      if (device && owner && !owner.removed_at) {
        if (typeof device.participant_id === 'string' && device.participant_id !== participantId) {
          return jsonResponse({ replacementParticipantId: device.participant_id })
        }
        if (typeof device.device_id === 'string') countUnfocused = device.device_id === owner.device_id
      }
      if (action === 'sync_device_identity') return jsonResponse({ ok: true })
    }

    if (action === 'get_hotspot_pins' || action === 'save_hotspot_pins') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效，請重新加入。' }, 403)
      const { questionId } = input
      if (!validUuid(questionId)) return jsonResponse({ message: '題目資料格式不正確。' }, 400)

      if (action === 'get_hotspot_pins') {
        const { data, error } = await supabase.from('hotspot_pins').select('positions, questions!inner(session_id)')
          .eq('question_id', questionId).eq('participant_id', participant.id).eq('questions.session_id', sessionId).maybeSingle()
        if (error) throw error
        return jsonResponse({ pins: data?.positions || [] })
      }

      const pins = input.pins
      if (!Array.isArray(pins) || pins.length > 10
        || !pins.every(pin => typeof pin === 'string' && /^(0[.][0-9]{4}|1[.]0000),(0[.][0-9]{4}|1[.]0000)$/.test(pin))) {
        return jsonResponse({ message: '圖釘座標格式不正確。' }, 400)
      }
      const { data: accepted, error } = await supabase.rpc('save_hotspot_pins', {
        target_session: sessionId, target_question: questionId, actor: participant.id, pins,
      })
      if (error) throw error
      return jsonResponse({ accepted })
    }

    if (action === 'choose_classroom_group') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效，請重新加入。' }, 403)
      const { data, error } = await supabase.rpc('change_classroom_groups', {
        target_session: sessionId, actor: participant.id, operation: 'choose',
        input: { id: input.groupId, round: input.round, name: input.name },
      })
      if (error) return jsonResponse({ message: error.code === 'P0001' ? error.message : '無法選組。' }, 409)
      return jsonResponse({ groups: data })
    }

    // Keeps last_seen_at meaningful — it was written once at join and never
    // again, so it always equalled joined_at — and accumulates the time the
    // page spent hidden, which tells the presenter who drifted away.
    if (action === 'heartbeat') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效。' }, 403)
      const reported = Number(input.unfocusedMs)
      // A single report cannot exceed the interval by much; anything larger is a
      // clock jump rather than inattention.
      const unfocused = Number.isFinite(reported) ? Math.min(Math.max(Math.round(reported), 0), 30 * 60_000) : 0
      const streak = Number(input.focusStreakMs)
      const focusStreak = Number.isFinite(streak) ? Math.min(Math.max(Math.round(streak), 0), 12 * 60 * 60_000) : 0
      const { error } = await supabase.rpc('bump_participant_presence', {
        target_id: participantId,
        unfocused_delta: countUnfocused ? unfocused : 0,
        focus_streak: focusStreak,
      })
      if (error) throw error
      return jsonResponse({ ok: true, participantState: { id: participant.id, session_id: sessionId, hand_raised_at: participant.hand_raised_at } })
    }

    // Asking to be called on. A toggle rather than a one-way set, because a
    // student who puts a hand up and thinks better of it should be able to take
    // it down without waiting for the presenter to notice.
    if (action === 'set_hand') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效。' }, 403)
      const raised = input.raised !== false
      const { data: updated, error } = await supabase.from('participants')
        .update({ hand_raised_at: raised ? new Date().toISOString() : null })
        .eq('id', participantId)
        .eq('session_id', sessionId)
        .select('*').single()
      if (error) throw error
      return jsonResponse({ ok: true, participantState: updated })
    }

    if (['get_custom_quiz', 'submit_custom_quiz', 'retry_custom_quiz_grading', 'prepare_quiz_handwriting'].includes(action)) {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效，請重新掃描 QR Code 加入場次。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '測驗資料格式不正確。' }, 400)
      const { data: question, error: questionError } = await supabase.from('questions')
        .select('id, session_id, status, type, title, target_participant_ids, started_at, answer_seconds').eq('id', questionId).eq('session_id', sessionId).maybeSingle()
      if (questionError) throw questionError
      if (!question || question.type !== 'custom_quiz') return jsonResponse({ message: '找不到自訂測驗。' }, 404)
      if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
      const { data: quiz, error: quizError } = await supabase.from('quizzes').select('*')
        .eq('question_id', questionId).eq('session_id', sessionId).maybeSingle()
      if (quizError) throw quizError

      if (action === 'get_custom_quiz') {
        if (question.title === '出題中，請稍候') return jsonResponse({ generating: true })
        if (question.title === '出題失敗，請重新派送') {
          return jsonResponse({ message: 'AI 出題暫時失敗，請等待教師重新派送。' }, 503)
        }
        if (!quiz) return jsonResponse({ generating: true })
        const [{ data: items, error: itemError }, { data: attempt, error: attemptError }] = await Promise.all([
          supabase.from('quiz_items').select('*').eq('quiz_id', quiz.id).order('position'),
          supabase.from('quiz_attempts').select('*').eq('quiz_id', quiz.id).eq('participant_id', participantId).maybeSingle(),
        ])
        if (itemError || attemptError) throw itemError || attemptError
        let answers: unknown[] = []
        if (attempt) {
          const { data, error } = await supabase.from('quiz_item_answers').select('*').eq('attempt_id', attempt.id)
          if (error) throw error
          answers = await Promise.all((data || []).map(async ({ image_path, ...answer }) => {
            if (!image_path) return answer
            const { data: signed } = await supabase.storage.from('interact-exam-answers').createSignedUrl(image_path, 3600)
            return { ...answer, image_url: signed?.signedUrl || null }
          }))
        }
        // Once the quiz is over, what the right answers were. A student who
        // is told a score and not what they should have written has been
        // given a mark, not a lesson.
        let keys: unknown[] = []
        if (quiz.graded !== false && question.status !== 'active' && (items || []).length) {
          const { data } = await supabase.from('quiz_item_keys')
            .select('item_id, accepted_answers')
            .in('item_id', (items || []).map((item) => item.id))
          keys = data || []
        }
        return jsonResponse({ quiz, items: items || [], attempt: attempt || null, answers, keys })
      }

      if (!quiz || question.title === '出題中，請稍候') return jsonResponse({ message: '自訂測驗仍在出題中，請稍候。' }, 409)

      const { data: activeSession, error: sessionError } = await supabase.from('sessions')
        .select('status').eq('id', sessionId).maybeSingle()
      if (sessionError) throw sessionError

      if (action === 'retry_custom_quiz_grading') {
        if (quiz.graded === false || quiz.original_exam?.collectOnly) return jsonResponse({ message: '這份作答不會自動評分。' }, 409)
        const { data: attempt, error: attemptError } = await supabase.from('quiz_attempts')
          .update({ status: 'grading', error_message: null, graded_at: null })
          .eq('quiz_id', quiz.id).eq('participant_id', participantId).eq('status', 'failed')
          .select('*').maybeSingle()
        if (attemptError) throw attemptError
        if (!attempt) return jsonResponse({ message: '目前沒有可重新評分的作答。' }, 409)
        EdgeRuntime.waitUntil(gradeCustomQuizAttempt(attempt.id, quiz.original_exam || undefined))
        return jsonResponse({ attempt })
      }

      if (activeSession?.status !== 'active' || question.status !== 'active') {
        return jsonResponse({ message: '測驗已停止作答。' }, 409)
      }
      if (question.answer_seconds && question.started_at && Date.now() > Date.parse(question.started_at) + (question.answer_seconds + 3) * 1000) {
        return jsonResponse({ message: '作答時間已結束。' }, 409)
      }
      const handwritingPrefix = (itemId: string) => `sessions/${sessionId}/${quiz.id}/${participantId}/${itemId}/`
      if (action === 'prepare_quiz_handwriting') {
        const { data: item, error: lookupError } = await supabase.from('quiz_items').select('id,position')
          .eq('quiz_id', quiz.id).eq('id', validUuid(input.itemId) ? input.itemId : quiz.id).maybeSingle()
        if (lookupError) throw lookupError
        const layout = item && quiz.original_exam?.items?.[item.position - 1]
        if (!layout || (!layout.handwriting && !layout.workings)) {
          return jsonResponse({ message: '這一題未開啟手寫作答。' }, 400)
        }
        const { data: submitted, error } = await supabase.from('quiz_attempts').select('id')
          .eq('quiz_id', quiz.id).eq('participant_id', participantId).maybeSingle()
        if (error) throw error
        if (submitted) return jsonResponse({ message: '測驗已交卷。' }, 409)
        const extension = input.mimeType === 'image/jpeg' ? 'jpg' : input.mimeType === 'image/png' ? 'png' : input.mimeType === 'image/webp' ? 'webp' : ''
        if (!extension) return jsonResponse({ message: '請使用 JPG、PNG 或 WebP 手寫圖片。' }, 400)
        const storagePath = handwritingPrefix(item.id) + crypto.randomUUID() + '.' + extension
        const { data, error: uploadError } = await supabase.storage.from('interact-exam-answers').createSignedUploadUrl(storagePath)
        if (uploadError) throw uploadError
        return jsonResponse({ storagePath, uploadToken: data.token })
      }
      const submittedAnswers = Array.isArray(input.answers) ? input.answers : []
      const { data: items, error: itemError } = await supabase.from('quiz_items').select('*')
        .eq('quiz_id', quiz.id).order('position')
      if (itemError) throw itemError
      if (!items?.length || submittedAnswers.length !== items.length) {
        return jsonResponse({ message: '請完成所有題目後再送出。' }, 400)
      }
      const submittedByItem = new Map<string, { answerText: string; answerValues: string[]; matrixValues: string[]; imagePath: string }>()
      for (const raw of submittedAnswers) {
        if (!raw || typeof raw !== 'object') return jsonResponse({ message: '作答資料格式不正確。' }, 400)
        const answer = raw as Record<string, unknown>
        const itemId = typeof answer.itemId === 'string' ? answer.itemId : ''
        if (!validUuid(itemId) || submittedByItem.has(itemId)) return jsonResponse({ message: '作答題號不正確。' }, 400)
        const answerText = typeof answer.answerText === 'string' ? answer.answerText.trim().slice(0, 4000) : ''
        const answerValues = Array.isArray(answer.answerValues)
          ? [...new Set(answer.answerValues.filter((value): value is string => typeof value === 'string').map((value) => value.trim()).filter(Boolean))].slice(0, 30)
          : []
        const matrixValues = Array.isArray(answer.matrixValues)
          ? answer.matrixValues.slice(0, 31).map(value => typeof value === 'string' ? value.trim() : '')
          : []
        submittedByItem.set(itemId, { answerText, answerValues, matrixValues, imagePath: typeof answer.imagePath === 'string' ? answer.imagePath : '' })
      }
      const attemptId = crypto.randomUUID()
      const responses: Array<{ attempt_id: string; item_id: string; answer_text: string | null; answer_values: string[] | null; image_path?: string }> = []
      for (const item of items) {
        const submitted = submittedByItem.get(item.id)
        if (!submitted) return jsonResponse({ message: '作答題目不完整。' }, 400)
        if (quiz.original_exam) {
          const layout = quiz.original_exam.items[item.position - 1]
          const imagePath = submitted.imagePath
          if (imagePath) {
            const prefix = handwritingPrefix(item.id)
            if ((!layout?.handwriting && !layout?.workings) || !imagePath.startsWith(prefix)
              || !/^[a-f\d-]{36}\.(jpg|png|webp)$/i.test(imagePath.slice(prefix.length))
              || !(await supabase.storage.from('interact-exam-answers').exists(imagePath)).data) {
              return jsonResponse({ message: `第 ${layout?.number || item.position} 題的手寫圖片未上傳成功。` }, 400)
            }
          }
          const selection = ['multiple_choice', 'matching', 'ordering'].includes(item.type)
          const values = submitted.answerValues
          if (selection && (values.some(value => !item.options.includes(value))
            || (item.type === 'multiple_choice' && !item.allow_multiple && values.length > 1)
            || (item.type !== 'multiple_choice' && values.length > 0 && values.length !== item.options.length))) {
            return jsonResponse({ message: `第 ${layout?.number || item.position} 題的選項不正確。` }, 400)
          }
          responses.push({
            attempt_id: attemptId, item_id: item.id, answer_text: selection || layout?.handwriting ? null : submitted.answerText || null,
            answer_values: selection ? values : null, ...(imagePath && { image_path: imagePath }),
          })
          continue
        }
        const surveyDetails = quiz.graded === false ? item.survey_details : null
        const matrixRows: string[] = surveyDetails?.matrix_rows || []
        const choice = item.type === 'multiple_choice'
        const values = matrixRows.length ? submitted.matrixValues : submitted.answerValues
        const answered = choice ? values.some(Boolean) : Boolean(submitted.answerText)
        if (!answered && surveyDetails?.required === false) continue
        if (!answered) return jsonResponse({ message: `請完成第 ${item.position} 題。` }, 400)
        if (choice) {
          const correctCount = matrixRows.length ? values.length === matrixRows.length : item.allow_multiple || values.length === 1
          if (!correctCount || values.some(value => !item.options.includes(value))) {
            return jsonResponse({ message: `請完成第 ${item.position} 題的有效選項。` }, 400)
          }
        }
        const other = quiz.graded === false && choice && !matrixRows.length ? surveyOtherOption(item.options, surveyDetails?.other_option) : undefined
        const selectedOther = other !== undefined && values.includes(other)
        if (selectedOther && surveyOtherNeedsText(other) && !submitted.answerText) {
          return jsonResponse({ message: `請說明第 ${item.position} 題選擇的「其他」。` }, 400)
        }
        responses.push({
          attempt_id: attemptId,
          item_id: item.id,
          answer_text: !choice || selectedOther ? submitted.answerText || null : null,
          answer_values: choice ? values : null,
        })
      }

      if (quiz.original_exam) {
        const { data: attempt, error } = await supabase.rpc('submit_original_exam', {
          target_session: sessionId, target_question: questionId, target_quiz: quiz.id, actor: participantId,
          actor_name: participant.name, attempt_id: attemptId, responses,
        })
        if (error?.code === '23505') return jsonResponse({ message: '這份測驗已經送出，不能修改答案。' }, 409)
        if (error?.code === 'P0001') return jsonResponse({ message: error.message }, 409)
        if (error) throw error
        if (attempt.status === 'grading') EdgeRuntime.waitUntil(gradeCustomQuizAttempt(attempt.id, quiz.original_exam))
        return jsonResponse({ attempt })
      }
      if (quiz.graded === false) {
        const { data: attempt, error } = await supabase.rpc('submit_classroom_survey', {
          target_session: sessionId, target_question: questionId, target_quiz: quiz.id,
          actor: participantId, participant_display_name: participant.name, attempt_id: attemptId, responses,
        })
        if (error?.code === '23505') return jsonResponse({ message: '這份問卷已經送出，不能修改答案。' }, 409)
        if (error?.code === 'P0001') return jsonResponse({ message: error.message }, 409)
        if (error) throw error
        return jsonResponse({ attempt })
      }

      const { data: attempt, error: attemptError } = await supabase.from('quiz_attempts').insert({
        id: attemptId,
        session_id: sessionId,
        question_id: questionId,
        quiz_id: quiz.id,
        participant_id: participantId,
        participant_name: participant.name,
        status: 'grading',
        max_score: quiz.total_points,
      }).select('*').single()
      if (attemptError) {
        if (attemptError.code === '23505') return jsonResponse({ message: '這份測驗已經送出，不能修改答案。' }, 409)
        throw attemptError
      }
      try {
        if (responses.length) {
          const { error: answerError } = await supabase.from('quiz_item_answers').insert(responses)
          if (answerError) throw answerError
        }
        const { error: placeholderError } = await supabase.from('answers').insert({
          session_id: sessionId,
          question_id: questionId,
          participant_id: participantId,
          participant_name: participant.name,
          answer_text: '[自訂測驗評分中]',
        })
        if (placeholderError) throw placeholderError
      } catch (error) {
        await supabase.from('quiz_attempts').delete().eq('id', attemptId)
        throw error
      }

      if (items.every((item) => item.type === 'multiple_choice')) {
        await gradeCustomQuizAttempt(attemptId)
        const { data: gradedAttempt, error: gradedAttemptError } = await supabase.from('quiz_attempts')
          .select('*').eq('id', attemptId).single()
        if (gradedAttemptError) throw gradedAttemptError
        return jsonResponse({ attempt: gradedAttempt })
      }

      EdgeRuntime.waitUntil(gradeCustomQuizAttempt(attemptId))
      return jsonResponse({ attempt })
    }


    // Ordering and matching are filed here rather than straight into `answers`,
    // because the key they are marked against is deliberately out of the
    // student's reach — comparing the two has to happen on this side.
    if (action === 'submit_written_answer' || action === 'get_written_grade') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限失效，請重新加入場次。' }, 403)
      if (action === 'get_written_grade') {
        if (!validUuid(input.answerId)) return jsonResponse({ message: '作答資料格式不正確。' }, 400)
        const { data, error } = await supabase.from('written_answer_grades')
          .select(`${writtenGradeColumns},answers!inner(id)`).eq('answer_id', input.answerId)
          .eq('answers.session_id', sessionId).eq('answers.participant_id', participant.id).maybeSingle()
        if (error) throw error
        if (!data) return jsonResponse({ message: '找不到這份作答的評分。' }, 404)
        const { answers: _answer, ...grade } = data
        return jsonResponse({ grade: writtenGradeStatus(grade) })
      }
      const answerText = typeof input.answerText === 'string' ? input.answerText.trim() : ''
      if (!validUuid(input.questionId) || !Number.isSafeInteger(input.round) || input.round < 1 ||
        input.round > 2147483647 || !answerText || answerText.length > 1000) {
        return jsonResponse({ message: '作答資料格式不正確。' }, 400)
      }
      const { data, error } = await supabase.rpc('submit_written_answer', {
        target_session: sessionId, target_question: input.questionId, target_participant: participant.id,
        target_round: input.round, response_text: answerText,
      })
      if (error) throw error
      if (!data?.answer) return jsonResponse({ message: '這一輪已停止作答或作答時間已到。' }, 409)
      if (data.created) EdgeRuntime.waitUntil(gradeWrittenAnswer(supabase, data.answer.id))
      return jsonResponse({ answer: data.answer })
    }

    if (action === 'submit_ordered_answer') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
      const rawValues: unknown[] = Array.isArray(input.values) ? input.values : []
      const values = rawValues.filter((value): value is string => typeof value === 'string')
        .map((value) => value.slice(0, 500)).slice(0, 20)
      if (!values.length) return jsonResponse({ message: '請先完成作答。' }, 400)

      const { data: question, error: questionError } = await supabase.from('questions')
        .select('id, type, status, options, answer_round, answer_seconds, started_at, target_participant_ids')
        .eq('id', questionId).eq('session_id', sessionId).maybeSingle()
      if (questionError) throw questionError
      if (!question || !['ordering', 'matching'].includes(question.type)) {
        return jsonResponse({ message: '找不到這一題。' }, 404)
      }
      if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
      if (question.status !== 'active') return jsonResponse({ message: '本題已停止作答。' }, 409)
      // The insert policy enforces the deadline for answers the browser writes
      // directly, but this path runs as service_role and skips it, so the same
      // rule — the limit plus three seconds for a slow phone — is applied here.
      if (question.answer_seconds && question.started_at) {
        const closesAt = new Date(question.started_at).getTime() + (question.answer_seconds + 3) * 1000
        if (Date.now() > closesAt) return jsonResponse({ message: '作答時間已經結束。' }, 409)
      }
      const { data: activeSession } = await supabase.from('sessions').select('status').eq('id', sessionId).maybeSingle()
      if (activeSession?.status !== 'active') return jsonResponse({ message: '課程已經結束。' }, 409)
      if (values.length !== (question.options as string[]).length) {
        return jsonResponse({ message: '作答數量與題目不符。' }, 400)
      }

      const { data: key } = await supabase.from('question_keys')
        .select('correct_values').eq('question_id', questionId).maybeSingle()
      // No key means the presenter asked for an opinion, not an answer, so the
      // row is filed unmarked and the panel reports the spread instead.
      const correct = key?.correct_values as string[] | undefined
      const isCorrect = correct?.length
        ? correct.length === values.length && correct.every((value, index) => value === values[index])
        : null

      const { data: saved, error: insertError } = await supabase.from('answers').insert({
        session_id: sessionId,
        question_id: questionId,
        participant_id: participantId,
        participant_name: participant.name,
        answer_values: values,
        is_correct: isCorrect,
        round: question.answer_round,
      }).select('*').maybeSingle()
      if (insertError) {
        if (insertError.code === '23505') return jsonResponse({ message: '這一輪你已經作答過了。' }, 409)
        throw insertError
      }
      // The key itself is never returned — only whether they matched it.
      return jsonResponse({ answer: saved, isCorrect })
    }

    // --- 討論板 ---
    //
    // Posting a card is an ordinary insert from the page, the way a danmaku
    // message is, so it lands on the wall at once and the row-level policy does
    // the checking. The three actions here are the ones a policy cannot do,
    // because each of them turns on knowing WHICH student is asking — and all
    // a policy can see is that the row names somebody in this session.
    if (['prepare_board_upload', 'get_group_board_wall', 'get_my_board_posts', 'withdraw_board_post', 'edit_board_post', 'toggle_board_reaction'].includes(action)) {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)

      // Before the board is revealed the class cannot read the table at all, so
      // a student's own cards have to come back through here. After it is
      // revealed the page reads the wall directly and this still answers,
      // which is what lets the composer show "you have used 2 of 3" either way.
      if (action === 'get_group_board_wall') {
        const questionId = typeof input.questionId === 'string' ? input.questionId : ''
        if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
        const { data: groupBoard, error: boardError } = await supabase.from('questions')
          .select('target_participant_ids, board_revealed_at').eq('id', questionId).eq('session_id', sessionId)
          .eq('type', 'board').maybeSingle()
        if (boardError) throw boardError
        if (!groupBoard?.target_participant_ids?.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
        if (!groupBoard.board_revealed_at) return jsonResponse({ posts: [], reactions: [] })
        const { data: posts, error: postsError } = await supabase.from('board_posts')
          .select('*').eq('question_id', questionId).eq('session_id', sessionId).order('created_at')
        if (postsError) throw postsError
        const reactions = []
        const ids = (posts || []).map(post => post.id)
        for (let index = 0; index < ids.length; index += 100) {
          const { data, error } = await supabase.from('board_reactions')
            .select('post_id, participant_id, emoji').in('post_id', ids.slice(index, index + 100))
          if (error) throw error
          reactions.push(...(data || []))
        }
        return jsonResponse({ posts: attachBoardUrls(supabase, posts || []), reactions })
      }

      if (action === 'get_my_board_posts') {
        const questionId = typeof input.questionId === 'string' ? input.questionId : ''
        if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
        const { data, error } = await supabase.from('board_posts')
          .select('*')
          .eq('question_id', questionId)
          .eq('session_id', sessionId)
          .eq('participant_id', participantId)
          .order('created_at')
        if (error) throw error
        return jsonResponse({ posts: attachBoardUrls(supabase, data || []) })
      }

      const { data: boardSession, error: boardSessionError } = await supabase.from('sessions')
        .select('status').eq('id', sessionId).maybeSingle()
      if (boardSessionError) throw boardSessionError
      if (boardSession?.status !== 'active') return jsonResponse({ message: '課程已經結束。' }, 409)

      if (action === 'prepare_board_upload') {
        const questionId = typeof input.questionId === 'string' ? input.questionId : ''
        if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
        const { data: question, error: questionError } = await supabase.from('questions')
          .select('id, status, type, board_formats, target_participant_ids').eq('id', questionId).eq('session_id', sessionId).maybeSingle()
        if (questionError) throw questionError
        if (!question || question.type !== 'board') return jsonResponse({ message: '找不到這個討論板。' }, 404)
        if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
        if (question.status !== 'active') return jsonResponse({ message: '討論板已經結束。' }, 409)

        const kind = typeof input.kind === 'string' ? input.kind : ''
        if (!['image', 'file', 'audio', 'drawing'].includes(kind)) return jsonResponse({ message: '這個格式不需要上傳。' }, 400)
        if (!(question.board_formats as string[] || []).includes(kind)) {
          return jsonResponse({ message: '這個討論板沒有開放這種回覆方式。' }, 409)
        }
        const fileName = typeof input.fileName === 'string' ? input.fileName.trim().slice(0, 200) : ''
        const fileSize = Number(input.fileSize)
        if (!fileName || !Number.isInteger(fileSize) || fileSize < 1 || fileSize > MAX_UPLOAD_BYTES) {
          return jsonResponse({ message: '檔案資料不正確，單檔上限 200 MB。' }, 400)
        }
        const fileId = crypto.randomUUID()
        const storagePath = `${boardStoragePrefix(sessionId, questionId, participantId)}${fileId}/${storageSafeName(fileName)}`
        const { data, error } = await supabase.storage.from(BOARD_BUCKET).createSignedUploadUrl(storagePath)
        if (error) throw error
        const { data: publicData } = supabase.storage.from(BOARD_BUCKET).getPublicUrl(storagePath)
        return jsonResponse({ storagePath, uploadToken: data.token, publicUrl: publicData.publicUrl })
      }

      if (action === 'withdraw_board_post') {
        const postId = typeof input.postId === 'string' ? input.postId : ''
        if (!validUuid(postId)) return jsonResponse({ message: '貼文資料不正確。' }, 400)
        // Marked rather than removed: the report still shows it was written,
        // and the per-student limit cannot be reset by deleting and reposting.
        const { data, error } = await supabase.from('board_posts')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', postId)
          .eq('session_id', sessionId)
          .eq('participant_id', participantId)
          .is('deleted_at', null)
          .select('id').maybeSingle()
        if (error) throw error
        if (!data) return jsonResponse({ message: '找不到這則貼文，或它已經收回了。' }, 404)
        return jsonResponse({ ok: true })
      }

      // Fixing a typo without losing the card. Withdrawing and reposting was
      // the only way before, and it costs the student one of their allotted
      // cards — the count deliberately does not come back — so a spelling
      // mistake was effectively permanent.
      if (action === 'edit_board_post') {
        const postId = typeof input.postId === 'string' ? input.postId : ''
        if (!validUuid(postId)) return jsonResponse({ message: '貼文資料不正確。' }, 400)

        const { data: existing, error: readError } = await supabase.from('board_posts')
          .select('id, kind')
          .eq('id', postId)
          .eq('session_id', sessionId)
          .eq('participant_id', participantId)
          .is('deleted_at', null)
          .maybeSingle()
        if (readError) throw readError
        if (!existing) return jsonResponse({ message: '找不到這則貼文，或它已經收回了。' }, 404)

        const text = typeof input.body === 'string' ? input.body.trim().slice(0, 1000) : ''
        if (!text) return jsonResponse({ message: '內容不能是空的。' }, 400)

        // A link card carries its address in url and nothing in body, so that
        // is the field the student is actually looking at. Same scheme repair
        // the compose box does, for the same reason.
        const patch = existing.kind === 'link'
          ? { url: /^https?:\/\//i.test(text) ? text : `https://${text}` }
          : { body: text }

        const { data, error } = await supabase.from('board_posts')
          .update({ ...patch, edited_at: new Date().toISOString() })
          .eq('id', postId)
          .eq('session_id', sessionId)
          .eq('participant_id', participantId)
          .is('deleted_at', null)
          .select('id').maybeSingle()
        if (error) throw error
        if (!data) return jsonResponse({ message: '找不到這則貼文，或它已經收回了。' }, 404)
        return jsonResponse({ ok: true })
      }

      // A second tap takes the reaction back, which is why this is a toggle
      // rather than an insert: the page does not have to know what it already
      // sent, and two taps in quick succession cannot leave a duplicate.
      const postId = typeof input.postId === 'string' ? input.postId : ''
      if (!validUuid(postId)) return jsonResponse({ message: '貼文資料不正確。' }, 400)
      const emoji = typeof input.emoji === 'string' ? input.emoji.trim().slice(0, 8) : ''
      if (!emoji) return jsonResponse({ message: '沒有指定反應。' }, 400)
      const { data: post, error: postError } = await supabase.from('board_posts')
        .select('id, question_id, participant_id').eq('id', postId).eq('session_id', sessionId).maybeSingle()
      if (postError) throw postError
      if (!post) return jsonResponse({ message: '找不到這則貼文。' }, 404)
      // Not your own. Hiding the button on the page is a courtesy; this is the
      // rule. The counts are what the class reads the wall by, so a vote for
      // yourself is worth refusing rather than merely discouraging.
      if (post.participant_id === participantId) {
        return jsonResponse({ message: '不能對自己的貼文按讚。' }, 409)
      }
      const { data: board } = await supabase.from('questions')
        .select('board_revealed_at, target_participant_ids').eq('id', post.question_id).maybeSingle()
      if (!board?.board_revealed_at) return jsonResponse({ message: '討論板還沒有開放瀏覽。' }, 409)
      if (board.target_participant_ids && !board.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
      const { data: existing } = await supabase.from('board_reactions')
        .select('post_id').eq('post_id', postId).eq('participant_id', participantId).eq('emoji', emoji).maybeSingle()
      if (existing) {
        const { error } = await supabase.from('board_reactions')
          .delete().eq('post_id', postId).eq('participant_id', participantId).eq('emoji', emoji)
        if (error) throw error
        return jsonResponse({ reacted: false })
      }
      const { error: insertError } = await supabase.from('board_reactions')
        .insert({ post_id: postId, participant_id: participantId, session_id: sessionId, emoji })
      if (insertError) throw insertError
      return jsonResponse({ reacted: true })
    }

    // The answer to a 排序題 or 配對題, once it can no longer be used to
    // answer with. The key is denied to the class outright, so that nobody can
    // read it out of devtools before answering — which also meant that
    // afterwards a student had no way of finding out what the right order was.
    // Being told your sequence was wrong, and not what right looked like, is
    // the least useful thing a question can do.
    if (action === 'get_question_key') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
      const { data: question, error: questionError } = await supabase.from('questions')
        .select('id, type, status, target_participant_ids').eq('id', questionId).eq('session_id', sessionId).maybeSingle()
      if (questionError) throw questionError
      if (!question) return jsonResponse({ message: '找不到這一題。' }, 404)
      if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
      // While it is still open the key is still the answer.
      if (question.status === 'active') return jsonResponse({ correctValues: [] })
      const { data, error } = await supabase.from('question_keys')
        .select('correct_values').eq('question_id', questionId).eq('session_id', sessionId).maybeSingle()
      if (error) throw error
      return jsonResponse({ correctValues: data?.correct_values || [] })
    }

    if (action === 'get_file_result') {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
      const { data, error } = await supabase.from('file_responses')
        .select('id, name, mime_type, storage_path, analysis_status, analysis_json, submitted_at, analyzed_at')
        .eq('question_id', questionId)
        .eq('session_id', sessionId)
        .eq('participant_id', participantId)
        .order('submitted_at')
      if (error) throw error
      // Only a finished mark is handed over. A failure is the teacher's problem
      // to retry, not something to show a student as though they were graded,
      // and error_message carries server detail that is not theirs to read.
      const responses = (data || []).map((row) => ({
        id: row.id,
        name: row.name,
        mime_type: row.mime_type,
        storage_path: row.storage_path,
        analysis_status: row.analysis_status,
        analysis_json: row.analysis_status === 'success' ? row.analysis_json : null,
        submitted_at: row.submitted_at,
        analyzed_at: row.analyzed_at,
      }))
      return jsonResponse({ responses })
    }

    if (['prepare_file_upload', 'submit_file_response'].includes(action)) {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '題目資料不正確。' }, 400)
      const { data: question, error: questionError } = await supabase.from('questions')
        .select('id, status, type, target_participant_ids').eq('id', questionId).eq('session_id', sessionId).maybeSingle()
      if (questionError) throw questionError
      if (!question || !['file_upload', 'drawing'].includes(question.type)) {
        return jsonResponse({ message: '找不到檔案上傳題。' }, 404)
      }
      if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)
      if (question.status !== 'active') return jsonResponse({ message: '教師已停止收件。' }, 409)

      const fileName = typeof input.fileName === 'string' ? input.fileName.trim().slice(0, 200) : ''
      const fileSize = Number(input.fileSize)
      if (!fileName || !Number.isInteger(fileSize) || fileSize < 1 || fileSize > MAX_UPLOAD_BYTES) {
        return jsonResponse({ message: '檔案資料不正確，單檔上限 200 MB。' }, 400)
      }

      if (action === 'prepare_file_upload') {
        const fileId = crypto.randomUUID()
        const storagePath = `sessions/${sessionId}/files/responses/${questionId}/${participantId}/${fileId}/${storageSafeName(fileName)}`
        const { data, error } = await supabase.storage.from('interact-files').createSignedUploadUrl(storagePath)
        if (error) throw error
        return jsonResponse({ fileId, storagePath, uploadToken: data.token })
      }

      const storagePath = typeof input.storagePath === 'string' ? input.storagePath : ''
      const expectedPrefix = `sessions/${sessionId}/files/responses/${questionId}/${participantId}/`
      if (!storagePath.startsWith(expectedPrefix)) {
        return jsonResponse({ message: '檔案路徑不正確。' }, 400)
      }
      const mimeType = typeof input.mimeType === 'string' && input.mimeType.trim()
        ? input.mimeType.trim().slice(0, 150)
        : 'application/octet-stream'

      // A 電寫題 is one page, and sending a second one means the student
      // redrew it. Kept side by side they would be marked as two pages of one
      // answer — the marker reads a multi-file submission as chapters of the
      // same argument — so the first attempt would be graded alongside the
      // correction that was meant to replace it. An upload is the opposite: a
      // second photograph is page two, and both belong.
      if (question.type === 'drawing') {
        const { data: earlier } = await supabase.from('file_responses')
          .select('id, storage_path')
          .eq('question_id', questionId)
          .eq('participant_id', participantId)
        if (earlier?.length) {
          await supabase.storage.from('interact-files').remove(earlier.map((row) => row.storage_path))
          await supabase.from('file_responses').delete().in('id', earlier.map((row) => row.id))
        }
      }

      const { data: saved, error: insertError } = await supabase.from('file_responses').insert({
        session_id: sessionId,
        question_id: questionId,
        participant_id: participantId,
        participant_name: participant.name,
        name: fileName,
        mime_type: mimeType,
        file_size: fileSize,
        storage_path: storagePath,
      }).select('*').single()
      if (insertError) throw insertError

      // One placeholder answer per student keeps response counts and the presenter's
      // realtime refresh working the same way they do for recordings.
      const { count } = await supabase.from('answers')
        .select('id', { count: 'exact', head: true })
        .eq('question_id', questionId).eq('participant_id', participantId)
      if (!count) {
        await supabase.from('answers').insert({
          session_id: sessionId,
          question_id: questionId,
          participant_id: participantId,
          participant_name: participant.name,
          answer_text: question.type === 'drawing' ? '[已交電寫作答]' : '[已上傳檔案]',
        })
      }
      return jsonResponse({ response: saved })
    }
    if (['prepare_recording_upload', 'submit_recording', 'get_recording_result'].includes(action)) {
      const participant = await verifyParticipant(supabase, sessionId, participantId, participantToken)
      if (!participant) return jsonResponse({ message: '學員權限驗證失敗，請重新掃描 QR Code 加入。' }, 403)
      const questionId = typeof input.questionId === 'string' ? input.questionId : ''
      if (!validUuid(questionId)) return jsonResponse({ message: '錄音題目資料不正確。' }, 400)

      const { data: question, error: questionError } = await supabase
        .from('questions')
        .select('id, session_id, screenshot_id, type, status, prompt_text, target_participant_ids, audio_ai_grading')
        .eq('id', questionId)
        .eq('session_id', sessionId)
        .maybeSingle()
      if (questionError) throw questionError
      if (!question || !['pronunciation', 'oral_response'].includes(question.type)) {
        return jsonResponse({ message: '找不到錄音題目。' }, 404)
      }
      if (question.target_participant_ids && !question.target_participant_ids.includes(participantId)) return jsonResponse({ message: '這一題沒有派送給你。' }, 403)

      if (action === 'get_recording_result') {
        const { data: response, error } = await supabase
          .from('audio_responses')
          .select('id, session_id, question_id, participant_id, participant_name, mime_type, duration_ms, analysis_status, detected_language, transcript, score, analysis_json, error_message, submitted_at, analyzed_at, storage_path')
          .eq('question_id', questionId)
          .eq('participant_id', participantId)
          .eq('session_id', sessionId)
          .maybeSingle()
        if (error) throw error
        if (!response) return jsonResponse({ response: null })
        const { data: signed } = response.analysis_status === 'pending' ? { data: null } : await supabase.storage
          .from('interact-recordings')
          .createSignedUrl(response.storage_path, 3600)
        // This is the verified learner's own result. A missing playback URL
        // must not hide an already completed assessment. Never return internal
        // storage paths or provider error details to the public client.
        const { storage_path: _storagePath, error_message: _errorMessage, ...safeResponse } = response
        return jsonResponse({ response: { ...safeResponse,
          error_message: response.analysis_status === 'failed' ? 'AI 評測未完成，請告知講師。' : null,
          signed_url: signed?.signedUrl || null,
        } })
      }

      if (question.status !== 'active') return jsonResponse({ message: '本題已停止作答。' }, 409)

      const { data: activeSession, error: activeSessionError } = await supabase
        .from('sessions')
        .select('status')
        .eq('id', sessionId)
        .maybeSingle()
      if (activeSessionError) throw activeSessionError
      if (activeSession?.status !== 'active') return jsonResponse({ message: '課程已經結束，無法送出錄音。' }, 409)

      if (action === 'prepare_recording_upload') {
        const fileSize = Number(input.fileSize)
        if (!Number.isInteger(fileSize) || fileSize < 1 || fileSize > 10 * 1024 * 1024) {
          return jsonResponse({ message: '錄音檔不可超過 10 MB。' }, 400)
        }
        const { count, error: countError } = await supabase
          .from('answers')
          .select('id', { count: 'exact', head: true })
          .eq('question_id', questionId)
          .eq('participant_id', participantId)
        if (countError) throw countError
        if (count) return jsonResponse({ message: '本題已經送出錄音。' }, 409)
        const recordingId = crypto.randomUUID()
        const storagePath = `sessions/${sessionId}/recordings/${questionId}/${participantId}/${recordingId}.wav`
        const { data, error } = await supabase.storage.from('interact-recordings').createSignedUploadUrl(storagePath)
        if (error) throw error
        return jsonResponse({ recordingId, storagePath, uploadToken: data.token })
      }

      const recordingId = typeof input.recordingId === 'string' ? input.recordingId : ''
      const storagePath = typeof input.storagePath === 'string' ? input.storagePath : ''
      const durationMs = Math.round(Number(input.durationMs))
      const expectedPath = `sessions/${sessionId}/recordings/${questionId}/${participantId}/${recordingId}.wav`
      if (!validUuid(recordingId) || storagePath !== expectedPath || durationMs < 250 || durationMs > 180_000) {
        return jsonResponse({ message: '錄音資料格式不正確。' }, 400)
      }
      const { data: audioBlob, error: downloadError } = await supabase.storage.from('interact-recordings').download(storagePath)
      if (downloadError || !audioBlob) return jsonResponse({ message: '找不到已上傳的錄音。' }, 400)
      if (audioBlob.size < 1 || audioBlob.size > 10 * 1024 * 1024) {
        await removeRecording(storagePath)
        return jsonResponse({ message: '錄音檔大小不符合限制。' }, 400)
      }

      const { data: response, error: responseError } = await supabase
        .from('audio_responses')
        .insert({
          id: recordingId,
          session_id: sessionId,
          question_id: questionId,
          participant_id: participantId,
          participant_name: participant.name,
          storage_path: storagePath,
          mime_type: 'audio/wav',
          duration_ms: durationMs,
          file_size: audioBlob.size,
        })
        .select('id, analysis_status, submitted_at')
        .single()
      if (responseError) throw responseError

      const { error: answerError } = await supabase.from('answers').insert({
        session_id: sessionId,
        question_id: questionId,
        participant_id: participantId,
        participant_name: participant.name,
        answer_text: '[錄音已送出]',
      })
      if (answerError) {
        await supabase.from('audio_responses').delete().eq('id', recordingId)
        await removeRecording(storagePath)
        throw answerError
      }

      if (question.audio_ai_grading === false) return jsonResponse({ response })
      EdgeRuntime.waitUntil((async () => {
        try {
          const { data: screenshot, error: screenshotError } = await supabase
            .from('screenshots')
            .select('public_url')
            .eq('id', question.screenshot_id)
            .single()
          if (screenshotError || !screenshot?.public_url) throw new Error('找不到錄音題目的截圖。')
          const request = {
            mode: question.type as 'pronunciation' | 'oral_response',
            promptText: question.prompt_text,
            screenshotUrl: screenshot.public_url,
            audioBytes: new Uint8Array(await audioBlob.arrayBuffer()),
            audioMimeType: 'audio/wav',
          }
          let analysis = null
          let lastError: unknown = null
          for (let attempt = 0; attempt < 2 && !analysis; attempt += 1) {
            try {
              analysis = await analyzeAudioResponse(request)
            } catch (error) {
              lastError = error
            }
          }
          if (!analysis) throw lastError || new Error('Audio analysis failed.')
          await supabase.from('audio_responses').update({
            analysis_status: 'success',
            detected_language: analysis.detected_language,
            transcript: analysis.transcript,
            score: analysis.score,
            analysis_json: analysis,
            analyzed_at: new Date().toISOString(),
          }).eq('id', recordingId)
          await supabase.from('answers').update({ answer_text: '[錄音分析完成]' })
            .eq('question_id', questionId)
            .eq('participant_id', participantId)
        } catch (error) {
          const detail = errorDetail(error, 'Audio analysis failed.')
          console.error('audio analysis failed', detail)
          await supabase.from('audio_responses').update({
            analysis_status: 'failed',
            error_message: detail.slice(0, 1000),
            analyzed_at: new Date().toISOString(),
          }).eq('id', recordingId)
          await supabase.from('answers').update({ answer_text: '[錄音分析失敗]' })
            .eq('question_id', questionId)
            .eq('participant_id', participantId)
        }
      })())
      return jsonResponse({ response })
    }

    if (action !== 'claim_buzzer' || !sessionId || !participantId) {
      return jsonResponse({ message: '不支援的學員操作。' }, 400)
    }

    const eventId = typeof input.eventId === 'string' ? input.eventId : ''
    if (!eventId) return jsonResponse({ message: '找不到這次搶答。' }, 400)

    const [{ data: session, error: sessionError }, { data: participant, error: participantError }] = await Promise.all([
      supabase
        .from('sessions')
        .select('status')
        .eq('id', sessionId)
        .maybeSingle(),
      supabase
        .from('participants')
        .select('id')
        .eq('id', participantId)
        .eq('session_id', sessionId)
        .maybeSingle(),
    ])
    if (sessionError) throw sessionError
    if (participantError) throw participantError
    if (!session) return jsonResponse({ message: '找不到場次。' }, 404)
    if (session.status !== 'active') return jsonResponse({ message: '課程已經結束，無法再搶答。' }, 409)
    if (!participant) return jsonResponse({ message: '找不到這位學員。' }, 404)

    const { data, error } = await supabase.rpc('claim_buzzer', {
      p_event_id: eventId,
      p_session_id: sessionId,
      p_participant_id: participantId,
    })
    if (error) throw error

    const event = Array.isArray(data) ? data[0] : data
    if (!event) return jsonResponse({ message: '這次搶答已失效。' }, 404)
    if (!event.payload?.finalized && !event.payload?.winner_id) {
      return jsonResponse({ message: '主講者尚未開始搶答，或這次搶答已失效。', event }, 409)
    }
    return jsonResponse({ event, won: event.payload?.winner_id === participantId })
  } catch (error) {
    const detail = errorDetail(error, 'Participant action failed.')
    console.error('participant-action failed', detail)
    return jsonResponse({
      message: action === 'claim_buzzer'
        ? '搶答失敗，請稍後再試。'
        : action === 'join_session'
          ? '加入場次失敗，請稍後再試。'
          : '錄音處理失敗，請稍後再試。',
    }, 500)
  }
})
