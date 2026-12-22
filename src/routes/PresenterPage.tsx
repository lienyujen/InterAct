import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AssignmentProgress } from '../lib/assignmentProgress'
import { pendingAssignment } from '../lib/assignmentProgress'
import { createPresenterQuestionFocus } from '../lib/presenterQuestionFocus'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { PresenterControlPanel } from '../components/PresenterControlPanel'
import { PresenterSettingsModal } from '../components/PresenterSettingsModal'
import type { PresenterCaptionSettings } from '../components/PresenterSettingsModal'
import { LiveCaptionOverlay } from '../components/LiveCaptionOverlay'
import { BuzzerOverlay } from '../components/BuzzerOverlay'
import { QRCodePanel } from '../components/QRCodePanel'
import { ExitTicketResult } from '../components/ExitTicketResult'
import { LotteryOverlay } from '../components/LotteryOverlay'
import { QuestionEditor } from '../components/QuestionEditor'
import { CameraPollCaptureModal } from '../components/CameraPollCaptureModal'
import { CameraPollResult } from '../components/CameraPollResult'
import type { DispatchRequest, GeneratedItems } from '../components/QuestionEditor'
import type { CustomQuizSettings } from '../lib/customQuiz'
import { QuestionHistory } from '../components/QuestionHistory'
import { QuestionResult } from '../components/QuestionResult'
import { CustomQuizResult } from '../components/CustomQuizResult'
import { SetupNotice } from '../components/SetupNotice'
import { TextDispatchModal } from '../components/TextDispatchModal'
import { FileTransferModal } from '../components/FileTransferModal'
import { finalizeLottery } from '../lib/lottery'
import { captureCrop } from '../lib/captureGeometry'
import { optionCandidates } from '../lib/optionCandidates'
import { getPresenterToken } from '../lib/presenterAuth'
import { edgeFunctionErrorMessage } from '../lib/functionErrors'
import { sliceRegions } from '../lib/sliceImage'
import { endManagedSession } from '../lib/presenterSessions'
import { isBuzzerPending } from '../lib/buzzer'
import { buildJoinUrl } from '../lib/qrcode'
import { createRealtimeCaptionConnection } from '../lib/liveCaptions'
import { createGeminiCaptionConnection } from '../lib/geminiCaptions'
import { createInterpretationAudioBroadcaster } from '../lib/liveInterpretation'
import { logDiagnostic } from '../lib/diagnostics'
import { createCoalescedLoader } from '../lib/coalescedLoad'
import { createCaptionTextNormalizer } from '../lib/traditionalChinese'
import { SOURCE_CAPTION_LANGUAGE, resolvedCaptionLanguage } from '../lib/captionLanguages'
import { isSupabaseConfigured, requireSupabase } from '../lib/supabase'
import { useStandingsBroadcast } from '../lib/standings'
import { useSessionPresence } from '../lib/useSessionPresence'
import type { AiSummary, Answer, AudioResponse, BuzzerSessionEvent, CameraPollResult as CameraPollResultData, ExitTicket, FileResponse, SharedFile, LotterySessionEvent, Participant, PresenterQuizResults, Question, QuestionAnalysis, Session, SessionEvent } from '../types'
import { useParams } from 'react-router-dom'
import type { RealtimeChannel } from '@supabase/supabase-js'

function microphoneErrorMessage(error: unknown) {
  if (!(error instanceof DOMException)) return error instanceof Error ? error.message : '無法讀取麥克風。'
  if (error.name === 'NotAllowedError') return 'Windows 或程式未允許使用麥克風。'
  if (error.name === 'NotFoundError') return '找不到可用的麥克風。'
  if (error.name === 'NotReadableError') return '麥克風正被其他程式獨占，暫時無法使用。'
  if (error.name === 'OverconstrainedError') return '先前選擇的麥克風目前不可用。'
  return error.message || '無法讀取麥克風。'
}

function realtimeRetryDelay(message: string) {
  const match = message.match(/try again in\s+([\d.]+)\s*(ms|s)/i)
  if (!match) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  return Math.min(65_000, Math.max(500, match[2].toLowerCase() === 's' ? value * 1000 : value) + 350)
}

function readableRealtimeError(message: string) {
  if (/tokens per min|TPM/i.test(message)) return 'OpenAI 即時翻譯用量上限不足，請提高 API Project 的使用等級或限制。'
  if (/rate limit reached/i.test(message)) return 'OpenAI 即時翻譯連線頻率暫時達到上限，請稍候再試。'
  return message
}

export function PresenterPage() {
  const { sessionId = '' } = useParams()
  const [session, setSession] = useState<Session | null>(null)
  const [participants, setParticipants] = useState<Participant[]>([])
  const [questions, setQuestions] = useState<Question[]>([])
  const [answerCounts, setAnswerCounts] = useState<Record<string, number>>({})
  const [submissionProgress, setSubmissionProgress] = useState<AssignmentProgress | null>(null)
  const [submissionError, setSubmissionError] = useState(false)
  const repeatLock = useRef(false)
  const [selectedQuestionId, setSelectedQuestionId] = useState<string | null>(null)
  const questionFocus = useMemo(() => createPresenterQuestionFocus(sessionId), [sessionId])
  const [question, setQuestion] = useState<Question | null>(null)
  const [answers, setAnswers] = useState<Answer[]>([])
  const [audioResponses, setAudioResponses] = useState<AudioResponse[]>([])
  const [exitTickets, setExitTickets] = useState<ExitTicket[]>([])
  const [analysis, setAnalysis] = useState<QuestionAnalysis | null>(null)
  const [quizResults, setQuizResults] = useState<PresenterQuizResults | null>(null)
  const [analysisBusy, setAnalysisBusy] = useState(false)
  const [analysisError, setAnalysisError] = useState('')
  const [endClassConfirmOpen, setEndClassConfirmOpen] = useState(false)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)
  const [closingSession, setClosingSession] = useState(false)
  const [controlsOpen, setControlsOpen] = useState(false)
  const [editorOpen, setEditorOpen] = useState(false)
  const [textDispatchOpen, setTextDispatchOpen] = useState(false)
  const [textDispatchError, setTextDispatchError] = useState('')
  const [fileTransferOpen, setFileTransferOpen] = useState(false)
  const [sharedFiles, setSharedFiles] = useState<SharedFile[]>([])
  const [fileResponses, setFileResponses] = useState<FileResponse[]>([])
  const [collectQuestion, setCollectQuestion] = useState<Question | null>(null)
  const [fileBusyId, setFileBusyId] = useState('')
  // The presenter never needed the dispatched image back until 圖上點選, which
  // draws the class's taps onto it.
  const [questionScreenshotUrl, setQuestionScreenshotUrl] = useState<string | null>(null)
  // The ordering or matching answer. Kept here rather than read off the question
  // because it lives in a table the browser has no read grant on.
  const [orderingKey, setOrderingKey] = useState<string[] | null>(null)
  const preparedShotRef = useRef<{ screenshotId: string; storagePath: string; file: File } | null>(null)
  // Read by the polling timer, which must not overwrite a row mid-marking.
  const markingRef = useRef(false)
  const batchGradingRef = useRef(false)
  const [gradeProgress, setGradeProgress] = useState<{ done: number; total: number } | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsError, setSettingsError] = useState('')
  const [captionError, setCaptionError] = useState('')
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([])
  const [cameras, setCameras] = useState<MediaDeviceInfo[]>([])
  const [selectedMicrophoneId, setSelectedMicrophoneId] = useState(() => localStorage.getItem('interact:caption-microphone') || '')
  const [selectedCameraId, setSelectedCameraId] = useState(() => localStorage.getItem('interact:camera-device') || '')
  const [cameraPollRequest, setCameraPollRequest] = useState<DispatchRequest | null>(null)
  const [cameraPollResult, setCameraPollResult] = useState<CameraPollResultData | null>(null)
  const [cameraPollError, setCameraPollError] = useState('')
  const [lotteryEvent, setLotteryEvent] = useState<LotterySessionEvent | null>(null)
  const [buzzerEvent, setBuzzerEvent] = useState<BuzzerSessionEvent | null>(null)
  const [captureFile, setCaptureFile] = useState<File | null>(null)
  const [capturePreviewUrl, setCapturePreviewUrl] = useState<string | null>(null)
  const [captureSource, setCaptureSource] = useState<InterActCaptureSource | null>(null)
  const [selectionRect, setSelectionRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  const [selectionMode, setSelectionMode] = useState(false)
  const activeSelectionPointerId = useRef<number | null>(null)
  const selectionStartRef = useRef<{ x: number; y: number } | null>(null)
  const selectionRectRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const [liveCaptions, setLiveCaptions] = useState<Record<string, string>>({})
  const captionConnectionsRef = useRef<Array<{ close: () => void }>>([])
  const interpretationBroadcastersRef = useRef<Array<{ close: () => void }>>([])
  const captionWriteQueueRef = useRef<Promise<void>>(Promise.resolve())
  const captionRetryTimersRef = useRef<number[]>([])
  const captionDisplayTimersRef = useRef<Map<string, number>>(new Map())
  const captionHideTimersRef = useRef<Map<string, number>>(new Map())
  const pendingDisplayCaptionsRef = useRef<Map<string, string>>(new Map())
  const captionRunIdRef = useRef(0)
  const captionStreamRef = useRef<MediaStream | null>(null)
  const captionChannelRef = useRef<RealtimeChannel | null>(null)
  const interpretationAudioContextRef = useRef<AudioContext | null>(null)
  const recordingStateRecoveredRef = useRef(false)

  function prepareInterpretationAudioContext() {
    const current = interpretationAudioContextRef.current
    const audioContext = current && current.state !== 'closed'
      ? current
      : new AudioContext({ sampleRate: 24_000 })
    interpretationAudioContextRef.current = audioContext
    if (audioContext.state !== 'running') void audioContext.resume()
    return audioContext
  }
  const fallbackJoinUrl = useMemo(
    () => buildJoinUrl(session?.code || sessionId),
    [session?.code, sessionId],
  )
  const [joinUrl, setJoinUrl] = useState(fallbackJoinUrl)
  const { onlineParticipantIds } = useSessionPresence(sessionId, { role: 'presenter' })
  // Worked out here rather than in the roster window, which is only open when
  // the teacher opens it, and sent to each student as their own line.
  useStandingsBroadcast(sessionId, `${participants.length}:${onlineParticipantIds.join("|")}`, session?.classroom_groups)
  const raisedCount = useMemo(
    () => participants.filter((participant) => participant.hand_raised_at && !participant.removed_at).length,
    [participants],
  )
  const onlineParticipants = useMemo(
    () => participants.filter((participant) => onlineParticipantIds.includes(participant.id)),
    [onlineParticipantIds, participants],
  )

  const currentAssignment = questions.find(q => q.id === session?.current_question_id)
  const currentAssignmentId = currentAssignment?.id
  const currentAssignmentStatus = currentAssignment?.status
  const currentAssignmentType = currentAssignment?.type
  useEffect(() => {
    let active = true, inFlight = false
    setSubmissionProgress(null); setSubmissionError(false)
    if (!currentAssignmentId || ['send_screen', 'board', 'camera_poll'].includes(currentAssignmentType || '')) return
    const refresh = async () => {
      if (!active || inFlight || navigator.onLine === false || document.visibilityState === 'hidden') return
      const presenterToken = getPresenterToken(sessionId)
      if (!presenterToken) return
      inFlight = true
      try {
        const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
          timeout: 10_000, body: { action: 'assignment_progress', sessionId, presenterToken, questionId: currentAssignmentId },
        })
        if (!active) return
        if (error || data?.progress?.questionId !== currentAssignmentId) { setSubmissionError(true); return }
        setSubmissionProgress(data.progress as AssignmentProgress); setSubmissionError(false)
      } catch { if (active) setSubmissionError(true) } finally { inFlight = false }
    }
    void refresh()
    const timer = currentAssignmentStatus === 'active' ? window.setInterval(() => { void refresh() }, 2000) : null
    window.addEventListener('online', refresh); document.addEventListener('visibilitychange', refresh)
    return () => { active = false; if (timer !== null) window.clearInterval(timer); window.removeEventListener('online', refresh); document.removeEventListener('visibilitychange', refresh) }
  }, [sessionId, currentAssignmentId, currentAssignmentStatus, currentAssignmentType])
  const resultOnlineCount = question?.target_participant_ids
    ? onlineParticipants.filter(member => question.target_participant_ids?.includes(member.id)).length
    : onlineParticipants.length
  const pending = submissionProgress?.questionId === currentAssignmentId ? pendingAssignment(submissionProgress)
    : currentAssignment && !['send_screen','board','camera_poll'].includes(currentAssignment.type)
      ? { pending: [], total: 0, closed: currentAssignment.status !== 'active', questionId: currentAssignment.id } : null
  const quizProgress = currentAssignmentType === 'custom_quiz'
  const submission = pending && (currentAssignmentStatus === 'active' || quizProgress) ? {
    ...pending, showSubmitted: quizProgress, error: submissionError || !submissionProgress, pending: pending.pending.map(id => {
    const index = participants.findIndex(p => p.id === id)
    return { id, label: session?.anonymous_enabled ? (index < 0 ? '匿名學員' : `匿名學員 ${index + 1}`) : participants[index]?.name || '學員', online: onlineParticipantIds.includes(id) }
  }) } : null

  const clearCaptionDisplayTimers = useCallback(() => {
    for (const timer of captionDisplayTimersRef.current.values()) window.clearTimeout(timer)
    for (const timer of captionHideTimersRef.current.values()) window.clearTimeout(timer)
    captionDisplayTimersRef.current.clear()
    captionHideTimersRef.current.clear()
    pendingDisplayCaptionsRef.current.clear()
  }, [])

  const publishLiveCaption = useCallback((language: string, text: string, final: boolean) => {
    pendingDisplayCaptionsRef.current.set(language, text)
    const flush = (isFinal: boolean) => {
      const latest = pendingDisplayCaptionsRef.current.get(language) || ''
      pendingDisplayCaptionsRef.current.delete(language)
      setLiveCaptions((current) => ({ ...current, [language]: latest }))
      void captionChannelRef.current?.send({
        type: 'broadcast',
        event: 'caption',
        payload: { language, text: latest, final: isFinal, createdAt: new Date().toISOString() },
      })

      window.clearTimeout(captionHideTimersRef.current.get(language))
      captionHideTimersRef.current.set(language, window.setTimeout(() => {
        setLiveCaptions((current) => current[language] === latest ? { ...current, [language]: '' } : current)
        captionHideTimersRef.current.delete(language)
      }, 2000))
    }

    if (final) {
      window.clearTimeout(captionDisplayTimersRef.current.get(language))
      captionDisplayTimersRef.current.delete(language)
      flush(true)
      return
    }
    if (captionDisplayTimersRef.current.has(language)) return
    captionDisplayTimersRef.current.set(language, window.setTimeout(() => {
      captionDisplayTimersRef.current.delete(language)
      flush(false)
    }, 180))
  }, [])

  // Every student's page reports "still here" every 30 seconds, and that
  // writes last_seen_at on their participants row. With the class list
  // subscribed to every change on that table, a room of 145 produced 4.8 full
  // reloads a second — 40 queries and 700 rows a second, none of it because
  // anybody had done anything. Dispatching a screenshot then had to queue
  // behind all of it, which is what the room actually noticed.
  //
  // The row we need is in the payload, so apply it and ask for nothing.
  const applyParticipantChange = useCallback((payload: {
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
      const at = current.findIndex((entry) => entry.id === row.id)
      // Appended, not sorted. The list arrives ordered by joined_at and someone
      // we have not seen before joined last, so the order holds — and sorting
      // read joined_at off every row in the list to achieve nothing. One row
      // somewhere had no joined_at, and the whole presenter screen died on it
      // mid-dispatch. Which row is still unknown, hence the note below.
      if (at < 0) {
        if (!row.joined_at) {
          void window.interactDesktop?.logDiagnostic?.({
            event: 'participant_without_joined_at',
            eventType: payload.eventType,
            keys: Object.keys(payload.new || {}).sort().join(','),
          })
        }
        return [...current, row]
      }
      const next = [...current]
      next[at] = row
      return next
    })
  }, [])

  const reload = useRef(createCoalescedLoader())
  const loadAll = useCallback(() => reload.current(async () => {
    if (!isSupabaseConfigured || !sessionId || navigator.onLine === false) return
    const snapshot = questionFocus.snapshot()
    try {

    const supabase = requireSupabase()
    const initial = await Promise.all([
      supabase.from('sessions').select('*').eq('id', sessionId).single(),
      supabase.from('participants').select('*').eq('session_id', sessionId).order('joined_at'),
      supabase.from('questions').select('*').eq('session_id', sessionId).order('created_at'),
      supabase.from('answers').select('question_id').eq('session_id', sessionId),
      supabase.from('exit_tickets').select('*').eq('session_id', sessionId).order('submitted_at'),
    ])
    const readError = initial.find((result) => result.error)?.error
    if (readError) throw readError
    const [{ data: sessionData }, { data: participantData }, { data: questionListData }, { data: answerQuestionData }, { data: exitTicketData }] = initial
    if (!sessionData) return

    const nextSession = sessionData as Session | null
    const nextQuestions = (questionListData || []) as Question[]
    const focus = questionFocus.reconcile(snapshot, nextSession?.current_question_id || null, nextQuestions.map(item => item.id))
    if (!focus) return
    setSession(nextSession)
    setParticipants((participantData || []) as Participant[])
    setQuestions(nextQuestions)
    setExitTickets((exitTicketData || []) as ExitTicket[])
    const nextAnswerCounts = (answerQuestionData || []).reduce<Record<string, number>>((counts, answer) => {
      counts[answer.question_id] = (counts[answer.question_id] || 0) + 1
      return counts
    }, {})
    for (const item of nextQuestions) if (item.type === 'camera_poll' && item.camera_result) nextAnswerCounts[item.id] = item.camera_result.totalDetected
    setAnswerCounts(nextAnswerCounts)

    const targetQuestionId = focus.questionId

    if (targetQuestionId) {
      const detail = await Promise.all([
        supabase.from('questions').select('*').eq('id', targetQuestionId).single(),
        supabase.from('answers').select('*').eq('question_id', targetQuestionId).order('submitted_at'),
        supabase
          .from('ai_summaries')
          .select('*')
          .eq('question_id', targetQuestionId)
          .eq('type', 'question_analysis')
          .eq('status', 'success')
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
      ])
      const detailError = detail.find((result) => result.error)?.error
      if (detailError) throw detailError
      if (!questionFocus.accepts(snapshot)) return
      const [{ data: questionData }, { data: answerData }, { data: summaryData }] = detail
      setSelectedQuestionId(targetQuestionId)
      setQuestion(questionData as Question | null)
      setAnswers((answerData || []) as Answer[])
      setAnalysis(((summaryData as AiSummary | null)?.output_json as QuestionAnalysis | undefined) || null)
      const loadedQuestion = questionData as Question | null
      if (loadedQuestion?.type === 'custom_quiz') {
        const presenterToken = getPresenterToken(sessionId)
        if (presenterToken) {
          const { data: quizData, error: quizError } = await supabase.functions.invoke('presenter-action', {
            body: { action: 'get_custom_quiz_results', sessionId, presenterToken, questionId: targetQuestionId },
          })
          if (quizError) throw quizError
          if (!questionFocus.accepts(snapshot)) return
          setQuizResults((quizData as PresenterQuizResults | null) || null)
        }
        setAudioResponses([])
      } else if (loadedQuestion && ['pronunciation', 'oral_response'].includes(loadedQuestion.type)) {
        setQuizResults(null)
        const presenterToken = getPresenterToken(sessionId)
        if (presenterToken) {
          const { data: recordingData } = await supabase.functions.invoke('presenter-action', {
            body: { action: 'get_recording_results', sessionId, presenterToken, questionId: targetQuestionId },
          })
          // The server signs a fresh URL every time this is asked for, so a
          // plain replace changes every <audio src> on each realtime event and
          // the player the presenter is listening to jumps back to the start.
          // The URL that is already playing stays; only the rest is taken.
          const nextResponses = (recordingData?.responses || []) as AudioResponse[]
          if (!questionFocus.accepts(snapshot)) return
          setAudioResponses((current) => {
            const playing = new Map(current.map((item) => [item.id, item.signed_url]))
            return nextResponses.map((item) => {
              const existing = playing.get(item.id)
              return existing ? { ...item, signed_url: existing } : item
            })
          })
        }
      } else {
        setQuizResults(null)
        setAudioResponses([])
      }
    } else {
      setQuestion(null)
      setAnswers([])
      setAudioResponses([])
      setQuizResults(null)
      setAnalysis(null)
    }
    } catch (error) {
      logDiagnostic('presenter_reload_failed', { message: error instanceof Error ? error.message : String(error) })
      // Keep the last successful classroom snapshot while reconnecting.
    }
  }), [questionFocus, sessionId])

  // A whole class answering at once is 145 INSERTs in a couple of seconds, and
  // every one of them used to mean another full reload. They all want the same
  // thing, so the first one waits a moment and the rest join it.
  const reloadTimer = useRef<number | null>(null)
  const scheduleReload = useCallback(() => {
    if (reloadTimer.current !== null) return
    reloadTimer.current = window.setTimeout(() => {
      reloadTimer.current = null
      void loadAll()
    }, 400)
  }, [loadAll])

  useEffect(() => () => {
    if (reloadTimer.current !== null) window.clearTimeout(reloadTimer.current)
  }, [])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  useEffect(() => {
    window.addEventListener('online', scheduleReload)
    return () => window.removeEventListener('online', scheduleReload)
  }, [scheduleReload])

  useEffect(() => {
    if (!session || recordingStateRecoveredRef.current) return
    recordingStateRecoveredRef.current = true
    if (!session.recording_enabled || captionConnectionsRef.current.length) return
    const presenterToken = getPresenterToken(session.id)
    if (!presenterToken) return
    void requireSupabase().functions.invoke('presenter-action', {
      body: {
        action: 'update_session',
        sessionId: session.id,
        presenterToken,
        recordingEnabled: false,
        captionsEnabled: false,
        captionStatus: 'idle',
      },
    }).then(({ error }) => {
      if (error) throw error
      return loadAll()
    }).catch((error: unknown) => {
      setCaptionError(error instanceof Error ? error.message : '無法清除上次中斷的課程錄製狀態。')
    })
  }, [loadAll, session])

  useEffect(() => {
    if (session?.id && window.interactDesktop) {
      window.interactDesktop.enterPresenterMode(session.id)
    }
  }, [session?.id])

  useEffect(() => {
    if (!session) return
    const fallback = buildJoinUrl(session.code)
    setJoinUrl(session.short_join_url || fallback)
    if (session.short_join_url) return

    const presenterToken = getPresenterToken(session.id)
    if (!presenterToken) return
    let cancelled = false

    requireSupabase().functions.invoke('shorten-url', {
      body: { sessionId: session.id, presenterToken, url: fallback },
    }).then(({ data, error }) => {
      if (!cancelled && !error && typeof data?.shortUrl === 'string') {
        setJoinUrl(data.shortUrl)
      }
    })

    return () => {
      cancelled = true
    }
  }, [session])

  useEffect(() => {
    if (!window.interactDesktop || selectionMode) return
    window.interactDesktop.setPresenterExpanded(
      controlsOpen || editorOpen || textDispatchOpen || settingsOpen || endClassConfirmOpen || closeConfirmOpen || fileTransferOpen,
      settingsOpen,
      editorOpen || fileTransferOpen,
    )
  }, [closeConfirmOpen, controlsOpen, editorOpen, endClassConfirmOpen, fileTransferOpen, selectionMode, settingsOpen, textDispatchOpen])

  useEffect(() => {
    if (!isSupabaseConfigured || !sessionId) return
    const supabase = requireSupabase()
    const channel = supabase
      .channel(`presenter:${sessionId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sessions', filter: `id=eq.${sessionId}` }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'participants', filter: `session_id=eq.${sessionId}` }, applyParticipantChange)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'questions', filter: `session_id=eq.${sessionId}` }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'answers', filter: `session_id=eq.${sessionId}` }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'screenshots', filter: `session_id=eq.${sessionId}` }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'exit_tickets', filter: `session_id=eq.${sessionId}` }, scheduleReload)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'session_events', filter: `session_id=eq.${sessionId}` }, (payload) => {
        const event = payload.new as SessionEvent
        if (event.event_type === 'buzzer') {
          setBuzzerEvent(event)
          setLotteryEvent(null)
        } else if (event.event_type === 'lottery') {
          setLotteryEvent(event)
          setBuzzerEvent(null)
        }
      })
      .subscribe((status) => { if (status === 'SUBSCRIBED') scheduleReload() })
    return () => {
      supabase.removeChannel(channel)
    }
  }, [applyParticipantChange, loadAll, scheduleReload, sessionId])

  useEffect(() => {
    if (!isSupabaseConfigured || !sessionId) return
    const supabase = requireSupabase()
    const channel = supabase.channel(`captions:${sessionId}`).subscribe()
    captionChannelRef.current = channel
    return () => {
      captionChannelRef.current = null
      supabase.removeChannel(channel)
    }
  }, [sessionId])

  const refreshMediaDevices = useCallback(async () => {
    setSettingsError('')
    const attempts = await Promise.allSettled([
      navigator.mediaDevices.getUserMedia({ audio: true }),
      navigator.mediaDevices.getUserMedia({ video: true }),
    ])
    attempts.forEach((attempt) => { if (attempt.status === 'fulfilled') attempt.value.getTracks().forEach((track) => track.stop()) })
    try {
      const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'audioinput')
      setMicrophones(devices)
      const videoDevices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput')
      setCameras(videoDevices)
      if (selectedMicrophoneId && !devices.some((device) => device.deviceId === selectedMicrophoneId)) {
        setSelectedMicrophoneId('')
        localStorage.removeItem('interact:caption-microphone')
      }
      if (selectedCameraId && !videoDevices.some((device) => device.deviceId === selectedCameraId)) {
        setSelectedCameraId('')
        localStorage.removeItem('interact:camera-device')
      }
      if (attempts.every((attempt) => attempt.status === 'rejected')) setSettingsError('無法讀取麥克風與相機，請檢查系統權限。')
    } catch (error) {
      setSettingsError(microphoneErrorMessage(error))
    }
  }, [selectedCameraId, selectedMicrophoneId])

  useEffect(() => {
    if (!settingsOpen) return
    const handleDeviceChange = () => void refreshMediaDevices()
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange)
    return () => navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange)
  }, [refreshMediaDevices, settingsOpen])

  function openPresenterSettings() {
    setSettingsError('')
    setSettingsOpen(true)
    void refreshMediaDevices()
  }

  useEffect(() => {
    if (!lotteryEvent || lotteryEvent.payload.finalized !== false) return
    const timer = window.setTimeout(() => {
      void finalizeLottery(sessionId, lotteryEvent.id, lotteryEvent.payload.winner_id)
        .then(setLotteryEvent)
        .catch((error) => setAnalysisError(error instanceof Error ? error.message : '抽籤停止失敗。'))
    }, lotteryEvent.payload.duration_ms)
    return () => window.clearTimeout(timer)
  }, [lotteryEvent, sessionId])

  async function updateSession(values: Partial<Session>) {
    if (!session) return
    const presenterToken = getPresenterToken(session.id)
    if (!presenterToken) {
      setAnalysisError('找不到講者權限，請重新加入場次。')
      return
    }
    setBusy(true)
    try {
      const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
        body: {
          action: 'update_session',
          sessionId: session.id,
          presenterToken,
          danmakuEnabled: values.danmaku_enabled,
          anonymousEnabled: values.anonymous_enabled,
          recordingEnabled: values.recording_enabled,
          captionsEnabled: values.captions_enabled,
          captionStatus: values.caption_status,
        },
      })
      if (error) throw error
      if (!data?.session) throw new Error(data?.message || '場次設定更新失敗。')
      setSession(data.session as Session)
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '場次設定更新失敗。')
    } finally {
      setBusy(false)
    }
  }

  const stopCourseRecording = useCallback(async (persistState = true, waitForWrites = true) => {
    captionRunIdRef.current += 1
    for (const timer of captionRetryTimersRef.current) window.clearTimeout(timer)
    captionRetryTimersRef.current = []
    for (const broadcaster of interpretationBroadcastersRef.current) broadcaster.close()
    interpretationBroadcastersRef.current = []
    for (const connection of captionConnectionsRef.current) connection.close()
    captionConnectionsRef.current = []
    for (const track of captionStreamRef.current?.getTracks() || []) track.stop()
    captionStreamRef.current = null
    const pendingWrites = captionWriteQueueRef.current
    captionWriteQueueRef.current = Promise.resolve()
    if (waitForWrites) await pendingWrites.catch(() => {})
    clearCaptionDisplayTimers()
    setLiveCaptions({})
    setCaptionError('')
    await captionChannelRef.current?.send({ type: 'broadcast', event: 'caption', payload: { cleared: true } })

    if (persistState) {
      const presenterToken = getPresenterToken(sessionId)
      if (presenterToken) {
        await requireSupabase().functions.invoke('presenter-action', {
          body: { action: 'update_session', sessionId, presenterToken, recordingEnabled: false, captionsEnabled: false, captionStatus: 'idle' },
        })
        await loadAll()
      }
    }
  }, [clearCaptionDisplayTimers, loadAll, sessionId])

  async function startCourseRecording(targetSession: Session | null = session, microphoneId = selectedMicrophoneId) {
    if (!targetSession || captionConnectionsRef.current.length) return
    const presenterToken = getPresenterToken(targetSession.id)
    if (!presenterToken) {
      setAnalysisError('找不到講者權限，請重新加入場次。')
      return
    }
    const interpretationAudioContext = targetSession.interpretation_audio_enabled
      ? prepareInterpretationAudioContext()
      : null

    setBusy(true)
    setAnalysisError('')
    setCaptionError('')
    setLiveCaptions({})
    const runId = ++captionRunIdRef.current
    let reconnectScheduled = false
    try {
      await captionChannelRef.current?.send({ type: 'broadcast', event: 'caption', payload: { cleared: true } })
      const { error: startingError } = await requireSupabase().functions.invoke('presenter-action', {
        body: { action: 'update_session', sessionId, presenterToken, recordingEnabled: true, captionStatus: 'starting' },
      })
      if (startingError) throw startingError
      const audioConstraints: MediaTrackConstraints = {
        ...(microphoneId ? { deviceId: { exact: microphoneId } } : {}),
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints })
      } catch (error) {
        if (!microphoneId || !(error instanceof DOMException) || !['NotFoundError', 'OverconstrainedError'].includes(error.name)) throw error
        setSelectedMicrophoneId('')
        localStorage.removeItem('interact:caption-microphone')
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
      }
      captionStreamRef.current = stream
      // Choosing 原始語言 is choosing not to be rewritten: the conversion also
      // swaps mainland vocabulary for Taiwanese (視頻 for 影片, 軟件 for 軟體),
      // which is wrong when the words themselves are what the lesson is about.
      const normalizeCaptionText = await createCaptionTextNormalizer(
        targetSession.caption_display_language !== SOURCE_CAPTION_LANGUAGE
        && (targetSession.caption_source_language === 'zh-tw'
          || targetSession.caption_display_language === 'zh-tw'
          || targetSession.interpretation_languages.includes('zh-tw')),
      )

      const persistCaption = async (language: string, text: string) => {
        const segmentId = crypto.randomUUID()
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const { error } = await requireSupabase().functions.invoke('presenter-action', {
              body: {
                action: 'append_caption',
                sessionId,
                presenterToken,
                segmentId,
                language,
                sourceLanguage: targetSession.caption_source_language,
                text,
              },
              timeout: 12_000,
            })
            if (error) throw error
            return
          } catch (error) {
            if (attempt === 0) {
              await new Promise((resolve) => window.setTimeout(resolve, 500))
              continue
            }
            console.error('Unable to persist caption segment', error)
            logDiagnostic('caption_persist_failed', {
              sessionId,
              language,
              message: await edgeFunctionErrorMessage(error, '字幕儲存失敗。'),
            })
            setCaptionError('字幕仍會顯示，但有一段逐字稿儲存失敗；請檢查網路後再結束課程。')
          }
        }
      }
      const onCaption = ({ language, text, final }: { language: string; text: string; final: boolean }) => {
        const normalizedText = normalizeCaptionText(language, text)
        publishLiveCaption(language, normalizedText, final)
        if (final) {
          captionWriteQueueRef.current = captionWriteQueueRef.current
            .catch(() => {})
            .then(() => persistCaption(language, normalizedText))
        }
      }
      const onError = (message: string) => {
        logDiagnostic('caption_service_error', { sessionId, message })
        setCaptionError(message)
        void requireSupabase().functions.invoke('presenter-action', {
          body: { action: 'update_session', sessionId, presenterToken, captionStatus: 'error' },
          timeout: 12_000,
        })
      }
      const onDisconnected = (message: string) => {
        if (reconnectScheduled || captionRunIdRef.current !== runId) return
        reconnectScheduled = true
        logDiagnostic('caption_transport_disconnected', { sessionId, message })
        setCaptionError('即時字幕連線中斷，正在自動重新連線…')
        const timer = window.setTimeout(() => {
          captionRetryTimersRef.current = captionRetryTimersRef.current.filter((item) => item !== timer)
          if (captionRunIdRef.current !== runId) return
          void (async () => {
            await stopCourseRecording(false, false)
            await startCourseRecording(targetSession, microphoneId)
          })().catch((error: unknown) => {
            const reconnectMessage = error instanceof Error ? error.message : '即時字幕自動重連失敗。'
            logDiagnostic('caption_reconnect_failed', { sessionId, message: reconnectMessage })
            setCaptionError(reconnectMessage)
          })
        }, 2_500)
        captionRetryTimersRef.current.push(timer)
      }

      const useGemini = !targetSession.interpretation_audio_enabled
      const openCaptionConnection = useGemini ? createGeminiCaptionConnection : createRealtimeCaptionConnection

      const targets = [...new Set([
        // "原始語言" means the transcript itself, so there is nothing to translate.
        ...(targetSession.caption_display_language !== SOURCE_CAPTION_LANGUAGE
          && targetSession.caption_display_language !== targetSession.caption_source_language
          ? [targetSession.caption_display_language]
          : []),
        ...(targetSession.interpretation_enabled ? targetSession.interpretation_languages : []),
      ])].filter((language) => language !== targetSession.caption_source_language)
      const transcriptionConnection = await openCaptionConnection({
          sessionId,
          presenterToken,
          mode: 'transcription',
          language: targetSession.caption_source_language,
          sourceLanguage: targetSession.caption_source_language,
          raw: targetSession.caption_display_language === SOURCE_CAPTION_LANGUAGE,
          stream,
          onCaption,
          onError,
          onDisconnected,
        })
      captionConnectionsRef.current = [transcriptionConnection]
      const connectTranslation = async (language: string, retryCount = 0): Promise<void> => {
        if (captionRunIdRef.current !== runId) return
        let translationConnection: { close: () => void } | null = null
        let retryScheduled = false
        try {
          translationConnection = await openCaptionConnection({
            sessionId,
            presenterToken,
            mode: 'translation',
            language,
            sourceLanguage: targetSession.caption_source_language,
            stream,
            onTranslatedAudio: targetSession.interpretation_audio_enabled && targetSession.interpretation_languages.includes(language)
              ? (translatedStream) => {
                  const audioContext = interpretationAudioContext || prepareInterpretationAudioContext()
                  void createInterpretationAudioBroadcaster(sessionId, language, translatedStream, audioContext, (message) => {
                    setCaptionError(`${language.toUpperCase()} 即時口譯語音：${message}`)
                  })
                    .then((broadcaster) => interpretationBroadcastersRef.current.push(broadcaster))
                    .catch((error: unknown) => setCaptionError(error instanceof Error ? error.message : '即時口譯語音啟動失敗。'))
                }
              : undefined,
            onCaption,
            onDisconnected,
            onError: (message) => {
              const retryDelay = realtimeRetryDelay(message)
              if (!retryScheduled && retryDelay !== null && retryCount < 2 && captionRunIdRef.current === runId) {
                retryScheduled = true
                setCaptionError(`${language.toUpperCase()} 即時口譯連線忙碌，正在自動重連…`)
                const timer = window.setTimeout(() => {
                  captionRetryTimersRef.current = captionRetryTimersRef.current.filter((item) => item !== timer)
                  translationConnection?.close()
                  if (translationConnection) {
                    captionConnectionsRef.current = captionConnectionsRef.current.filter((item) => item !== translationConnection)
                  }
                  void connectTranslation(language, retryCount + 1)
                }, retryDelay)
                captionRetryTimersRef.current.push(timer)
                return
              }
              setCaptionError(`${language.toUpperCase()} 即時口譯：${readableRealtimeError(message)}`)
            },
          })
          if (captionRunIdRef.current !== runId) {
            translationConnection.close()
            return
          }
          captionConnectionsRef.current.push(translationConnection)
        } catch (error) {
          const message = error instanceof Error ? error.message : '即時口譯連線失敗。'
          const retryDelay = realtimeRetryDelay(message)
          if (retryDelay !== null && retryCount < 2 && captionRunIdRef.current === runId) {
            setCaptionError(`${language.toUpperCase()} 即時口譯連線忙碌，正在自動重連…`)
            const timer = window.setTimeout(() => {
              captionRetryTimersRef.current = captionRetryTimersRef.current.filter((item) => item !== timer)
              void connectTranslation(language, retryCount + 1)
            }, retryDelay)
            captionRetryTimersRef.current.push(timer)
            return
          }
          setCaptionError(`${language.toUpperCase()} 即時口譯：${readableRealtimeError(message)}`)
        }
      }
      for (const language of targets) await connectTranslation(language)
      const { error: liveError } = await requireSupabase().functions.invoke('presenter-action', {
        body: { action: 'update_session', sessionId, presenterToken, captionStatus: 'live' },
      })
      if (liveError) throw liveError
      await loadAll()
    } catch (error) {
      await stopCourseRecording(false)
      await requireSupabase().functions.invoke('presenter-action', {
        body: { action: 'update_session', sessionId, presenterToken, recordingEnabled: false, captionsEnabled: false, captionStatus: 'error' },
      })
      const message = microphoneErrorMessage(error)
      setCaptionError(message || '課程錄製啟動失敗。')
      await loadAll()
    } finally {
      setBusy(false)
    }
  }

  async function toggleCourseRecording() {
    if (captionConnectionsRef.current.length) await stopCourseRecording()
    else await startCourseRecording()
  }

  async function toggleCaptionVisibility() {
    if (!session?.recording_enabled) return
    await updateSession({ captions_enabled: !session.captions_enabled })
  }

  async function savePresenterSettings(settings: PresenterCaptionSettings, microphoneId: string, cameraId: string) {
    if (!session) return
    const presenterToken = getPresenterToken(session.id)
    if (!presenterToken) {
      setSettingsError('找不到講師權限，請重新加入場次。')
      return
    }
    if (settings.interpretationAudioEnabled) prepareInterpretationAudioContext()

    setSettingsBusy(true)
    setSettingsError('')
    const captionsWereActive = captionConnectionsRef.current.length > 0
    const captionsWereVisible = session.captions_enabled
    try {
      if (captionsWereActive) await stopCourseRecording()
      const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
        body: {
          action: 'update_session',
          sessionId,
          presenterToken,
          captionSourceLanguage: settings.sourceLanguage,
          captionDisplayLanguage: settings.displayLanguage,
          captionFontSize: settings.fontSize,
          captionFontBold: settings.fontBold,
          captionPosition: settings.position,
          interpretationAudioEnabled: settings.interpretationAudioEnabled,
          interpretationLanguages: settings.interpretationLanguages,
        },
      })
      if (error) throw error
      if (!data?.session) throw new Error(data?.message || '字幕設定儲存失敗。')
      const nextSession = data.session as Session
      setSession(nextSession)
      setSelectedMicrophoneId(microphoneId)
      setSelectedCameraId(cameraId)
      if (microphoneId) localStorage.setItem('interact:caption-microphone', microphoneId)
      else localStorage.removeItem('interact:caption-microphone')
      if (cameraId) localStorage.setItem('interact:camera-device', cameraId)
      else localStorage.removeItem('interact:camera-device')
      setSettingsOpen(false)
      if (captionsWereActive) {
        await startCourseRecording(nextSession, microphoneId)
        if (captionsWereVisible) {
          await requireSupabase().functions.invoke('presenter-action', {
            body: { action: 'update_session', sessionId, presenterToken, captionsEnabled: true },
          })
          await loadAll()
        }
      } else await loadAll()
    } catch (error) {
      setSettingsError(error instanceof Error ? error.message : '字幕設定儲存失敗。')
    } finally {
      setSettingsBusy(false)
    }
  }

  useEffect(() => () => {
    clearCaptionDisplayTimers()
    for (const broadcaster of interpretationBroadcastersRef.current) broadcaster.close()
    for (const connection of captionConnectionsRef.current) connection.close()
    for (const track of captionStreamRef.current?.getTracks() || []) track.stop()
    void interpretationAudioContextRef.current?.close()
  }, [clearCaptionDisplayTimers])

  // Uploads the capture once and remembers it, so the AI read and the dispatch
  // that follows it share a single screenshot.
  async function prepareScreenshot(file: File) {
    const cached = preparedShotRef.current
    if (cached && cached.file === file) return cached
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const supabase = requireSupabase()
    const { data: prepared, error: prepareError } = await supabase.functions.invoke('presenter-action', {
      body: { action: 'prepare_screenshot_upload', sessionId, presenterToken, fileName: file.name },
    })
    if (prepareError) throw new Error(await edgeFunctionErrorMessage(prepareError, '無法準備截圖上傳。'))
    if (!prepared?.screenshotId || !prepared?.storagePath || !prepared?.uploadToken) {
      throw new Error(prepared?.message || '無法準備截圖上傳。')
    }
    const { error: uploadError } = await supabase.storage
      .from('interact-screenshots')
      .uploadToSignedUrl(prepared.storagePath, prepared.uploadToken, file, {
        contentType: file.type || 'image/png',
        upsert: false,
      })
    if (uploadError) throw uploadError
    const next = { screenshotId: prepared.screenshotId as string, storagePath: prepared.storagePath as string, file }
    preparedShotRef.current = next
    return next
  }

  // So the class is not handed the answer in reading order.
  function shuffle<T>(list: T[]) {
    const copy = [...list]
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const target = Math.floor(Math.random() * (index + 1))
      ;[copy[index], copy[target]] = [copy[target], copy[index]]
    }
    return copy
  }

  // 圖片排序: the AI picks the blocks, the presenter's machine cuts them out of
  // the capture it already holds, and the class reorders the pieces. Nothing is
  // shown in between — the tiles in their correct order would give it away.
  async function buildSlicedOptions(file: File, direction: string, count: number) {
    const presenterToken = requirePresenterToken()
    const prepared = await prepareScreenshot(file)
    const generated = await callPresenter({
      action: 'generate_question_items',
      sessionId,
      presenterToken,
      kind: 'regions',
      storagePath: prepared.storagePath,
      direction,
      count,
    }, 'AI 分割圖片失敗。') as { regions?: Array<{ box: number[]; label: string }> }

    const regions = generated.regions || []
    if (regions.length < 2) {
      throw new Error('AI 在這張截圖裡找不到可以排序的區塊，換一張或在題目欄說明要排什麼。')
    }
    const slices = await sliceRegions(file, regions)
    if (slices.length < 2) throw new Error('切出來的區塊太小，換一張截圖再試。')

    // Uploaded one at a time rather than all at once: this runs on classroom
    // wifi, and a burst of parallel uploads is how they start failing.
    const supabase = requireSupabase()
    const urls: string[] = []
    for (const slice of slices) {
      const spot = await callPresenter({
        action: 'prepare_screenshot_upload', sessionId, presenterToken, fileName: slice.name,
      }, '無法準備圖片上傳。')
      const { error } = await supabase.storage.from('interact-screenshots')
        .uploadToSignedUrl(spot.storagePath as string, spot.uploadToken as string, slice, {
          contentType: 'image/png', upsert: false,
        })
      if (error) throw error
      const { data } = supabase.storage.from('interact-screenshots').getPublicUrl(spot.storagePath as string)
      urls.push(data.publicUrl)
    }
    return urls
  }

  async function generateQuestionItems(kind: 'ordering' | 'matching', direction: string): Promise<GeneratedItems> {
    if (!captureFile) throw new Error('找不到截圖，請重新截圖。')
    const presenterToken = requirePresenterToken()
    const prepared = await prepareScreenshot(captureFile)
    const data = await callPresenter({
      action: 'generate_question_items', sessionId, presenterToken,
      storagePath: prepared.storagePath, kind, direction,
    }, 'AI 出題失敗。')
    return data as GeneratedItems
  }

  async function assertGroupDispatchAvailable(targetParticipantIds?: string[]) {
    if (!targetParticipantIds) return
    const presenterToken = getPresenterToken(sessionId)
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'check_group_dispatch', sessionId, presenterToken },
    })
    if (error || data?.supported !== true) throw new Error('請先更新 Supabase 後端以使用分組派題。')
  }

  async function uploadQuestionScreenshot(file: File, request: DispatchRequest) {
    const { type, allowMultiple, promptText, timing, key, maxPins, sentenceMode, shareScreenshot, quizSettings } = request
    const options = request.options
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    setBusy(true)
    try {
      const supabase = requireSupabase()
      if (request.targetParticipantIds) await assertGroupDispatchAvailable(request.targetParticipantIds)
      // Reuses the upload the AI already read, when there was one.
      if (request.writtenAssessment) {
        const { error: supportError } = await supabase.functions.invoke('presenter-action', {
          body: { action: 'get_written_grades', sessionId, presenterToken, questionId: crypto.randomUUID() },
        })
        if (supportError) throw new Error(await edgeFunctionErrorMessage(supportError, '請先更新 Supabase 後端以使用 AI 問答評分。'))
      }
      const prepared = await prepareScreenshot(file)

      // 配對題 is written here rather than in the dialog and is never drawn on the
      // way past: the presenter dispatches with their screen on the projector, so a
      // preview of the pairs would hand the class the answers.
      let dispatchOptions = options
      let dispatchKey = key
      if (type === 'matching') {
        const generated = await generateQuestionItems('matching', promptText)
        const pairs = generated.pairs || []
        if (pairs.length < 2) throw new Error('AI 在這張截圖裡找不到可以配對的內容，換一張或在出題方向欄說明要配什麼。')
        dispatchOptions = pairs.map((pair) => pair.left)
        const answers = pairs.map((pair) => pair.right)
        dispatchKey = { choices: shuffle(answers), correctValues: answers }
      }

      // 排序題 with 圖片分割 ticked: the options are tiles cut from the capture,
      // shuffled for the class, and the answer is the order the AI read them in.
      if (type === 'ordering' && request.sliceCount) {
        const tiles = await buildSlicedOptions(file, promptText, request.sliceCount)
        dispatchOptions = shuffle(tiles)
        dispatchKey = { choices: [], correctValues: request.sliceHasAnswer ? tiles : [] }
      }

      const { data, error } = await supabase.functions.invoke('presenter-action', {
        body: type === 'custom_quiz' ? {
          action: 'create_custom_quiz',
          targetParticipantIds: request.targetParticipantIds,
          sessionId,
          presenterToken,
          screenshotId: prepared.screenshotId,
          storagePath: prepared.storagePath,
          direction: quizSettings?.direction || promptText,
          requestedCount: quizSettings?.requestedCount ?? null,
          answerSeconds: timing.answerSeconds,
          requestedType: quizSettings?.requestedType || 'random',
        } : {
          action: 'create_question',
          targetParticipantIds: request.targetParticipantIds,
          sessionId,
          presenterToken,
          screenshotId: prepared.screenshotId,
          storagePath: prepared.storagePath,
          questionType: type,
          options: dispatchOptions,
          inferOptions: request.inferOptions,
          audioAiGrading: request.audioAiGrading,
          allowMultiple,
          prepareSeconds: timing.prepareSeconds,
          answerSeconds: timing.answerSeconds,
          maxPins,
          liveHotspot: type === 'hotspot',
          sentenceMode,
          shareScreenshot,
          boardFormats: request.boardFormats,
          boardMaxPosts: request.boardMaxPosts,
          boardSelfPaced: request.boardSelfPaced,
          choices: dispatchKey.choices,
          correctValues: dispatchKey.correctValues,
          promptText,
          ...(request.writtenAssessment ? { writtenGrading: true, ...request.writtenAssessment } : {}),
          cameraGestureMap: request.cameraGestureMap,
          cameraResult: type === 'camera_poll' ? request.cameraResult : null,
        },
      })
      if (error) throw new Error(await edgeFunctionErrorMessage(error, '截圖派題失敗。'))
      if (!data?.question) throw new Error(data?.message || '建立題目失敗。')
      if (request.writtenAssessment && !data.question.written_grading) throw new Error('此 Supabase 後端尚未支援 AI 問答評分，請先更新後端。')
      showDispatchedQuestion(data.question as Question)
    } finally {
      setBusy(false)
    }
  }

  function dataUrlToFile(dataUrl: string, filename: string) {
    const [meta, base64] = dataUrl.split(',')
    const mime = meta.match(/data:(.*);base64/)?.[1] || 'image/png'
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)

    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }

    return new File([bytes], filename, { type: mime })
  }

  async function captureWindowsScreen() {
    if (!window.interactDesktop) return

    setControlsOpen(false)
    setCapturePreviewUrl(null)
    setCaptureFile(null)
    setAnalysisError('')
    setSelectionRect(null)
    selectionStartRef.current = null
    selectionRectRef.current = null
    activeSelectionPointerId.current = null
    setSelectionMode(true)
    try {
      const source = await window.interactDesktop.startCaptureSelection()
      setCaptureSource(source)
    } catch (error) {
      setSelectionMode(false)
      setControlsOpen(true)
      const message = error instanceof Error ? error.message : '無法取得螢幕畫面。'
      setAnalysisError(`截圖無法開始：${message}`)
      void window.interactDesktop.logDiagnostic({ event: 'capture-start-failed', message })
      try {
        await window.interactDesktop.finishCaptureSelection(false)
      } catch {
        // The main process already attempts to restore the presenter window.
      }
    }
  }

  async function cropCapture(rect: { x: number; y: number; width: number; height: number }) {
    if (!captureSource) return

    const viewport = { width: window.innerWidth, height: window.innerHeight }
    const content = await window.interactDesktop?.selectionContentBounds?.()
    const display = captureSource.displayBounds

    const image = new Image()
    image.src = captureSource.thumbnailDataUrl
    await image.decode()

    if (!content || !display) throw new Error('請重新啟動新版教師端，以取得正確的螢幕座標。')
    const crop = captureCrop(rect, viewport, content, display, { width: image.naturalWidth, height: image.naturalHeight })
    const canvas = document.createElement('canvas')
    canvas.width = crop.width
    canvas.height = crop.height

    const context = canvas.getContext('2d')
    if (!context) throw new Error('無法建立截圖畫布，請重新截圖。')

    context.drawImage(
      image,
      crop.x,
      crop.y,
      canvas.width,
      canvas.height,
      0,
      0,
      canvas.width,
      canvas.height,
    )

    const dataUrl = canvas.toDataURL('image/png')
    const file = dataUrlToFile(dataUrl, `windows-selection-${Date.now()}.png`)
    setCaptureFile(file)
    setCapturePreviewUrl(dataUrl)
    setSelectionMode(false)
    setCaptureSource(null)
    setSelectionRect(null)
    selectionStartRef.current = null
    selectionRectRef.current = null
    activeSelectionPointerId.current = null
    setEditorOpen(true)
    await window.interactDesktop?.finishCaptureSelection(true)
  }

  function selectionRectangle(start: { x: number; y: number }, x: number, y: number) {
    return {
      x: Math.min(start.x, x),
      y: Math.min(start.y, y),
      width: Math.abs(x - start.x),
      height: Math.abs(y - start.y),
    }
  }

  function beginSelection(event: ReactPointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || activeSelectionPointerId.current !== null) return
    if (event.pointerType === 'mouse' && event.button !== 0) return

    event.preventDefault()
    activeSelectionPointerId.current = event.pointerId
    selectionStartRef.current = { x: event.clientX, y: event.clientY }
    const rect = { x: event.clientX, y: event.clientY, width: 0, height: 0 }
    selectionRectRef.current = rect
    setSelectionRect(rect)
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  function updateSelection(event: ReactPointerEvent<HTMLDivElement>) {
    const start = selectionStartRef.current
    if (activeSelectionPointerId.current !== event.pointerId || !start) return

    event.preventDefault()
    const rect = selectionRectangle(start, event.clientX, event.clientY)
    selectionRectRef.current = rect
    setSelectionRect(rect)
  }

  async function cancelSelection() {
    activeSelectionPointerId.current = null
    selectionStartRef.current = null
    selectionRectRef.current = null
    setSelectionMode(false)
    setCaptureSource(null)
    setSelectionRect(null)
    try {
      await window.interactDesktop?.finishCaptureSelection(true)
    } catch (error) {
      logDiagnostic('capture_restore_failed', { message: String(error) })
    }
    returnToClassView()
  }

  function finishSelection(event: ReactPointerEvent<HTMLDivElement>) {
    const start = selectionStartRef.current
    if (activeSelectionPointerId.current !== event.pointerId || !start) return

    event.preventDefault()
    const rect = selectionRectangle(start, event.clientX, event.clientY)
    activeSelectionPointerId.current = null
    selectionStartRef.current = null
    selectionRectRef.current = rect
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }

    if (rect.width < 16 || rect.height < 16) {
      void cancelSelection()
      return
    }

    setSelectionRect(rect)
    void cropCapture(rect).catch(async error => {
      setCaptureFile(null)
      setCapturePreviewUrl(null)
      setAnalysisError(`截圖裁切失敗：${error instanceof Error ? error.message : '請重新截圖。'}`)
      await cancelSelection()
    })
  }

  // Where every dispatch ends up. Sending something to the class is always
  // followed by watching the class answer it, so the dialog that sent it closes
  // and the panel that shows the answers opens. Without this the screen you land
  // on depends on which button you happened to press: 截圖派題 collapses to the
  // QR window, because taking the screenshot hid the controls and nothing brought
  // them back, while the others simply leave their own dialog covering the view.
  function returnToClassView() {
    setEditorOpen(false)
    setFileTransferOpen(false)
    setTextDispatchOpen(false)
    setSettingsOpen(false)
    setEndClassConfirmOpen(false)
    setCloseConfirmOpen(false)
    setControlsOpen(true)
    // React may already hold these flags after a slow dispatch. Still reset
    // native bounds rather than depend on a state change to run the effect.
    void window.interactDesktop?.setPresenterExpanded(true, false, false)
      .catch(error => logDiagnostic('presenter_return_failed', { message: String(error) }))
  }

  function showDispatchedQuestion(created: Question) {
    questionFocus.dispatch(created.id)
    setSelectedQuestionId(created.id)
    setSession(current => current ? { ...current, current_question_id: created.id,
      ...(created.type === 'board' ? { board_question_id: created.id } : {}),
    } : current)
    setQuestions(current => [
      ...current.filter(item => item.id !== created.id).map(item => created.type !== 'send_screen' && item.type !== 'board' && item.status === 'active'
        ? { ...item, status: 'stopped' as const } : item), created,
    ])
    setQuestion(created)
    setAnswers([])
    setAudioResponses([])
    setQuizResults(null)
    setAnalysis(null)
    setOrderingKey(null)
    setQuestionScreenshotUrl(null)
    returnToClassView()
    void loadAll()
  }

  function cancelCameraPoll() {
    localStorage.removeItem(`interact:camera-draft:${sessionId}`)
    setCameraPollRequest(null)
    setCameraPollResult(null)
    setCaptureFile(null)
    setCapturePreviewUrl(null)
    returnToClassView()
  }

  async function analyzeCameraPoll(imageDataUrl: string) {
    if (!cameraPollRequest) return
    setCameraPollError('')
    setBusy(true)
    try {
      const data = await callPresenter({
        action: 'analyze_camera_poll',
        sessionId,
        presenterToken: requirePresenterToken(),
        imageDataUrl,
        options: cameraPollRequest.options,
        gestureMap: cameraPollRequest.cameraGestureMap,
        cameraMode: cameraPollRequest.cameraPreset === 'poster' ? 'poster' : 'gestures',
        promptText: cameraPollRequest.promptText,
      }, 'AI 姿勢分析失敗。') as { result?: CameraPollResultData }
      if (!data.result) throw new Error('AI 沒有回傳可用的統計。')
      setCameraPollResult(data.result)
    } catch (error) {
      setCameraPollError(error instanceof Error ? error.message : 'AI 姿勢分析失敗。')
    } finally {
      setBusy(false)
    }
  }

  async function publishCameraPoll(result: CameraPollResultData, editedRequest?: DispatchRequest) {
    if (!captureFile || !cameraPollRequest) return
    setCameraPollResult(result)
    setCameraPollError('')
    try {
      // Pass the reviewed result explicitly because React state is asynchronous.
      const request = editedRequest || cameraPollRequest
      await uploadQuestionScreenshot(captureFile, { ...request, cameraResult: result })
      const channel = new BroadcastChannel(`interact:camera-poll:${sessionId}`)
      channel.postMessage({ type: 'published' })
      channel.close()
      localStorage.removeItem(`interact:camera-draft:${sessionId}`)
      setCameraPollRequest(null)
      setCameraPollResult(null)
      setCaptureFile(null)
      setCapturePreviewUrl(null)
      returnToClassView()
    } catch (error) {
      const message = error instanceof Error ? error.message : '發布相機作答失敗。'
      setCameraPollError(message)
      const channel = new BroadcastChannel(`interact:camera-poll:${sessionId}`)
      channel.postMessage({ type: 'published', error: message })
      channel.close()
    }
  }

  useEffect(() => {
    if (!cameraPollRequest || !window.interactDesktop) return
    const channel = new BroadcastChannel(`interact:camera-poll:${sessionId}`)
    channel.onmessage = (event) => {
      if (event.data?.type === 'cancelled') { cancelCameraPoll(); return }
      if (event.data?.type === 'publish' && event.data.result && event.data.request?.type === 'camera_poll') {
        void publishCameraPoll(event.data.result, event.data.request)
      }
    }
    return () => channel.close()
  })

  async function createScreenshotQuestion(request: DispatchRequest) {
    if (!captureFile) return

    setAnalysisError('')
    if (request.type === 'camera_poll') {
      setEditorOpen(false)
      setCameraPollRequest(request)
      setCameraPollResult(null)
      setCameraPollError('')
      setControlsOpen(true)
      if (window.interactDesktop) {
        localStorage.setItem(`interact:camera-draft:${sessionId}`, JSON.stringify(request))
        try { await window.interactDesktop.openCameraPoll(sessionId) }
        catch (error) {
          cancelCameraPoll()
          setAnalysisError(error instanceof Error ? error.message : '無法開啟相機作答視窗。')
        }
      }
      return
    }
    // Before the upload, not after. Closing the dialog on its own left nothing open
    // and controlsOpen still false from the screen capture, so the window collapsed
    // to the QR code for as long as the upload took and then expanded again — a
    // round trip through a window nobody asked to see. Opening the class view in
    // the same tick means it never collapses.
    returnToClassView()
    try {
      await uploadQuestionScreenshot(captureFile, request)
      setCaptureFile(null)
      setCapturePreviewUrl(null)
    } catch (error) {
      setAnalysisError(`截圖派題失敗：${error instanceof Error ? error.message : '請稍後再試。'}`)
      setEditorOpen(true)
    }
  }

  function cancelQuestionEditor() {
    // Also the class view: taking a screenshot collapsed the window, so closing
    // the dialog without dispatching would otherwise drop the presenter onto the
    // QR code rather than back where they started.
    returnToClassView()
    setCaptureFile(null)
    setCapturePreviewUrl(null)
  }

  async function stopQuestion() {
    if (!session?.current_question_id) return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: {
        action: 'stop_question',
        sessionId,
        presenterToken,
        questionId: session.current_question_id,
      },
    })
    if (error) throw error
    if (!data?.question) throw new Error(data?.message || '停止作答失敗。')
    const stopped = data.question as Question
    setQuestions(current => current.map(item => item.id === stopped.id ? stopped : item))
    setQuestion(current => current?.id === stopped.id ? stopped : current)
    setSubmissionProgress(current => current?.questionId === stopped.id ? { ...current, status: 'stopped' } : current)
  }

  // Reopening the question the class is on, so a teacher who stopped it can
  // give another minute without re-dispatching and losing the answers already in.
  async function resumeQuestion() {
    if (!session?.current_question_id) return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: {
        action: 'resume_question',
        sessionId,
        presenterToken,
        questionId: session.current_question_id,
      },
    })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, '恢復作答失敗。'))
    if (!data?.question) throw new Error(data?.message || '恢復作答失敗。')
  }

  // Putting an earlier question back in front of the class. Everything else
  // here acts on session.current_question_id, so a question that scrolled into
  // the history had no controls at all — including one left 'active' behind a
  // newer one, which no student could see and no button could reach.
  async function recallQuestion(questionId: string) {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'recall_question', sessionId, presenterToken, questionId },
    })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, '重新派送失敗。'))
    if (!data?.question) throw new Error(data?.message || '重新派送失敗。')
    // The class is on it again, so the panel should be too.
    showDispatchedQuestion(data.question as Question)
  }

  // The same question asked again after the class has argued about it. The
  // first round stays put; the comparison is the point.
  async function nextRound() {
    if (!question || repeatLock.current) return
    repeatLock.current = true
    try {
    if (question.type === 'camera_poll') {
      if (!questionScreenshotUrl) throw new Error('找不到原截圖，請重新截圖。')
      const blob = await (await fetch(questionScreenshotUrl)).blob()
      setCaptureFile(new File([blob], 'repeat-camera.png', { type: blob.type || 'image/png' }))
      const request: DispatchRequest = { type: 'camera_poll', options: question.options, promptText: question.prompt_text || '',
        allowMultiple: false, timing: { prepareSeconds: null, answerSeconds: null }, key: { choices: [], correctValues: [] },
        sliceCount: null, sliceHasAnswer: false, sentenceMode: false, shareScreenshot: true, maxPins: null,
        boardFormats: [], boardMaxPosts: null, boardSelfPaced: false, cameraGestureMap: question.camera_gesture_map,
        cameraPreset: question.camera_result?.mode === 'poster' ? 'poster' : 'choice',
        targetParticipantIds: question.target_participant_ids || undefined }
      setCameraPollRequest(request); setCameraPollResult(null); setCameraPollError(''); setControlsOpen(true)
      if (window.interactDesktop) {
        localStorage.setItem(`interact:camera-draft:${sessionId}`, JSON.stringify(request))
        try { await window.interactDesktop.openCameraPoll(sessionId) } catch (error) { cancelCameraPoll(); throw error }
      }
      return
    }
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'repeat_assignment', sessionId, presenterToken, questionId: question.id, requestId: crypto.randomUUID() },
    })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, '無法開始新的一輪。'))
    if (!data?.question) throw new Error(data?.message || '無法開始新的一輪。')
    showDispatchedQuestion(data.question as Question)
    } finally { repeatLock.current = false }
  }

  // Set after the fact as often as up front: the presenter can dispatch an
  // ordering question cold, let the class argue, then say what the answer was.
  // Every answer already in is re-marked, so the students see their result.
  async function setOrderingAnswer(values: string[]) {
    if (!question || !['ordering', 'matching'].includes(question.type)) return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const data = await callPresenter({
      action: 'set_ordering_key', sessionId, presenterToken, questionId: question.id, correctValues: values,
    }, '設定答案失敗。')
    setOrderingKey((data.correctValues || []) as string[])
    await loadAll()
  }

  async function setCorrectAnswer(answer: string) {
    if (!question || question.status === 'active') return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者權限，請重新加入場次。')
    const currentCorrectAnswers = question.correct_answers || []
    const correctAnswers = question.allow_multiple
      ? currentCorrectAnswers.includes(answer)
        ? currentCorrectAnswers.filter((option: string) => option !== answer)
        : [...currentCorrectAnswers, answer]
      : [answer]

    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: {
        action: 'grade_question',
        sessionId,
        presenterToken,
        questionId: question.id,
        correctAnswers,
      },
    })
    if (error) throw error
    if (!Array.isArray(data?.correctAnswers)) throw new Error(data?.message || '答案設定失敗。')
    setQuestion({
      ...question,
      correct_answer: question.allow_multiple ? null : data.correctAnswers[0] || null,
      correct_answers: data.correctAnswers,
    })
  }

  async function gradePendingFiles(questionId: string) {
    if (batchGradingRef.current || markingRef.current) return
    batchGradingRef.current = true
    setAnalysisError('')
    try {
      const presenterToken = requirePresenterToken()
      const data = await callPresenter({ action: 'get_file_responses', sessionId, presenterToken, questionId }, '無法讀取作答。')
      const rows = (data.responses || []) as FileResponse[]
      const pending = [...new Map(rows.filter(item => item.analysis_status === 'pending' || item.analysis_status === 'failed')
        .map(item => [item.participant_id, item])).values()]
      let failed = 0
      for (const [index, item] of pending.entries()) {
        setGradeProgress({ done: index, total: pending.length })
        try { await analyzeFileResponse(item.id, true) } catch { failed += 1 }
      }
      if (failed) setAnalysisError(failed + ' 份未完成批改，可再次一鍵批改。')
      await refreshFileResponses()
    } finally {
      batchGradingRef.current = false
      setGradeProgress(null)
    }
  }

  async function analyzeQuestion() {
    if (!question) return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      setAnalysisError('這個舊場次沒有講者 AI 權限，請建立新場次後再試。')
      return
    }

    setAnalysisBusy(true)
    setAnalysisError('')
    try {
      if (question.type === 'file_upload' || question.type === 'drawing') await gradePendingFiles(question.id)
      const { data, error } = await requireSupabase().functions.invoke('analyze-question', {
        body: { sessionId, questionId: question.id, presenterToken },
      })
      if (error) {
        const response = (error as Error & { context?: Response }).context
        let responseMessage = ''
        if (response) {
          try {
            const payload = await response.clone().json() as { message?: unknown }
            if (typeof payload.message === 'string') responseMessage = payload.message.trim()
          } catch {
            // Use the SDK message when the response is not JSON.
          }
        }
        if (responseMessage) throw new Error(responseMessage)
        throw error
      }
      if (!data?.analysis) throw new Error(data?.message || 'AI 沒有回傳分析結果。')
      setAnalysis(data.analysis as QuestionAnalysis)
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : 'AI 分析失敗。')
    } finally {
      setAnalysisBusy(false)
      setGradeProgress(null)
    }
  }

  async function updateCustomQuizAnswer(itemId: string, acceptedAnswers: string[]) {
    if (!question || question.type !== 'custom_quiz') return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('這個舊場次沒有講者修改答案的權限。')
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: {
        action: 'update_custom_quiz_key',
        sessionId,
        presenterToken,
        questionId: question.id,
        itemId,
        acceptedAnswers,
      },
    })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, '正確答案更新失敗。'))
    if (!data?.success) throw new Error(data?.message || '正確答案更新失敗。')
    await loadAll()
  }

  async function generateExitTicket() {
    if (session?.exit_ticket_prompt) return
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      setAnalysisError('這個舊場次沒有講者 AI 權限，請建立新場次後再試。')
      return
    }

    setBusy(true)
    setAnalysisError('')
    try {
      const { data, error } = await requireSupabase().functions.invoke('generate-exit-ticket', {
        body: { sessionId, presenterToken },
      })
      if (error) throw error
      if (!data?.prompt) throw new Error(data?.message || 'AI 沒有產生 Exit Ticket。')
      await loadAll()
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : 'Exit Ticket 產生失敗。')
    } finally {
      setBusy(false)
    }
  }

  async function openWordCloud() {
    if (window.interactDesktop) {
      await window.interactDesktop.openWordCloud(sessionId)
      return
    }
    const cloudUrl = `${window.location.origin}${window.location.pathname}#/word-cloud/${sessionId}`
    window.open(cloudUrl, `interact-word-cloud-${sessionId}`, 'popup,width=1100,height=720')
  }

  async function drawLottery() {
    await runLottery(onlineParticipants.map((participant) => participant.id), '目前沒有線上學生。')
  }

  async function startBuzzer() {
    if (!onlineParticipants.length) {
      setAnalysisError('目前沒有線上學生。')
      return
    }
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      setAnalysisError('這個舊場次沒有講者操作權限，請建立新場次後再試。')
      return
    }

    setBusy(true)
    setAnalysisError('')
    try {
      const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
        body: {
          action: 'start_buzzer',
          sessionId,
          presenterToken,
          candidateIds: onlineParticipants.map((participant) => participant.id),
        },
      })
      if (error) throw error
      if (!data?.event) throw new Error(data?.message || '搶答沒有成功開始。')
      const nextEvent = data.event as BuzzerSessionEvent
      setLotteryEvent(null)
      setBuzzerEvent(nextEvent)
      await window.interactDesktop?.showLottery(nextEvent)
      returnToClassView()
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '搶答啟動失敗。')
    } finally {
      setBusy(false)
    }
  }

  async function activateBuzzer(eventId: string) {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者操作權限。')

    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'activate_buzzer', sessionId, presenterToken, eventId },
    })
    if (error) throw error
    if (!data?.event) throw new Error(data?.message || '搶答沒有成功開始。')
    const nextEvent = data.event as BuzzerSessionEvent
    setBuzzerEvent(nextEvent)
    returnToClassView()
    await window.interactDesktop?.showLottery(nextEvent)
  }

  // Clearing every raised hand at once, from the count in the panel. Lowering
  // them one at a time lives in the roster, beside the name being answered.
  async function lowerHands() {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者操作權限。')
    const { error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'lower_hands', sessionId, presenterToken },
    })
    if (error) throw error
  }

  // Calling off a round nobody buzzed on. Without this the only way past the
  // overlay is to start another one.
  async function cancelBuzzer() {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('找不到講者操作權限。')
    const { error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'cancel_buzzer', sessionId, presenterToken },
    })
    if (error) throw error
    setBuzzerEvent(null)
  }

  async function drawUnanswered(questionId: string) {
    if (!onlineParticipants.length) {
      setAnalysisError('目前沒有線上學生。')
      return
    }

    setBusy(true)
    setAnalysisError('')
    try {
      const { data, error } = await requireSupabase()
        .from('answers')
        .select('*')
        .eq('session_id', sessionId)
        .eq('question_id', questionId)
      if (error) throw error

      const target = questions.find(item => item.id === questionId)
      const eligible = target?.target_participant_ids
        ? onlineParticipants.filter(participant => target.target_participant_ids?.includes(participant.id))
        : onlineParticipants
      const unansweredIds = optionCandidates((data || []) as Answer[], eligible, target?.answer_round || 1)

      if (!unansweredIds.length) {
        setAnalysisError('目前沒有符合本題資格且未作答的線上學員。')
        return
      }
      await invokeLottery(unansweredIds)
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '未作答學生抽選失敗。')
    } finally {
      setBusy(false)
    }
  }

  async function drawOption(questionId: string, option: string) {
    setBusy(true)
    setAnalysisError('')
    try {
      const target = questions.find(item => item.id === questionId)
      if (!target || !['poll', 'multiple_choice', 'true_false'].includes(target.type)) return
      const { data, error } = await requireSupabase().from('answers').select('*').eq('session_id', sessionId).eq('question_id', questionId)
      if (error) throw error
      const ids = optionCandidates((data || []) as Answer[], onlineParticipants, target.answer_round, option)
      if (!ids.length) { setAnalysisError('這個選項目前沒有可抽選的線上學生。'); return }
      await invokeLottery(ids)
    } catch (error) { setAnalysisError(error instanceof Error ? error.message : '依選項抽籤失敗。') }
    finally { setBusy(false) }
  }

  async function runLottery(candidateIds: string[], emptyMessage: string) {
    if (!candidateIds.length) {
      setAnalysisError(emptyMessage)
      return
    }

    setBusy(true)
    setAnalysisError('')
    try {
      await invokeLottery(candidateIds)
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '抽籤失敗。')
    } finally {
      setBusy(false)
    }
  }

  async function invokeLottery(candidateIds: string[]) {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      throw new Error('這個舊場次沒有講者操作權限，請建立新場次後再試。')
    }

    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'draw_lottery', sessionId, presenterToken, candidateIds },
    })
    if (error) throw error
    if (!data?.event) throw new Error(data?.message || '抽籤沒有回傳結果。')
    const nextEvent = data.event as LotterySessionEvent
    setLotteryEvent(nextEvent)
    returnToClassView()
    await window.interactDesktop?.showLottery(nextEvent)
  }

  async function selectLotteryCandidate(winnerId: string) {
    if (!lotteryEvent) return
    try {
      setLotteryEvent(await finalizeLottery(sessionId, lotteryEvent.id, winnerId))
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '抽籤停止失敗。')
      throw error
    }
  }



  // One fetch feeds both places uploads are shown; each takes the question it
  // is actually displaying rather than assuming they are the same one.
  const questionFileResponses = useMemo(
    () => question ? fileResponses.filter((item) => item.question_id === question.id) : [],
    [fileResponses, question],
  )
  const collectFileResponses = useMemo(
    () => collectQuestion ? fileResponses.filter((item) => item.question_id === collectQuestion.id) : [],
    [collectQuestion, fileResponses],
  )

  // Keep the collection tab pointing at the newest file_upload question so reopening
  // the modal (or reloading the page mid-class) shows what is currently being collected.
  useEffect(() => {
    const latest = questions.filter((item) => item.type === 'file_upload').at(-1) || null
    setCollectQuestion((current) => current?.id === latest?.id ? current : latest)
  }, [questions])

  function requirePresenterToken() {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) throw new Error('這個舊場次沒有講者操作權限，請建立新場次後再試。')
    return presenterToken
  }

  async function callPresenter(body: Record<string, unknown>, fallback: string) {
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', { body })
    if (error) throw new Error(await edgeFunctionErrorMessage(error, fallback))
    return data as Record<string, unknown>
  }

  const refreshSharedFiles = useCallback(async () => {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) return
    const { data } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'list_shared_files', sessionId, presenterToken },
    })
    setSharedFiles((data?.files || []) as SharedFile[])
  }, [sessionId])

  // Same question type and the same result view as a screenshot quiz; only the
  // material Gemini reads is different.
  async function createFileQuiz(fileId: string, settings: CustomQuizSettings, targetParticipantIds?: string[]) {
    const presenterToken = requirePresenterToken()
    setBusy(true)
    try {
      if (targetParticipantIds) await assertGroupDispatchAvailable(targetParticipantIds)
      const data = await callPresenter({
        action: 'create_custom_quiz',
        targetParticipantIds,
        sessionId,
        presenterToken,
        sharedFileId: fileId,
        sourceMode: settings.sourceMode,
        direction: settings.direction,
        requestedCount: settings.requestedCount,
        answerSeconds: settings.answerSeconds,
        requestedType: settings.requestedType,
      }, 'AI 出題失敗。')
      if (!data?.question) throw new Error('AI 未回傳已建立的題目。')
      showDispatchedQuestion(data.question as Question)
    } finally {
      setBusy(false)
    }
  }

  async function shareFiles(files: File[]) {
    const presenterToken = requirePresenterToken()
    const supabase = requireSupabase()
    setBusy(true)
    try {
      for (const file of files) {
        const prepared = await callPresenter({
          action: 'prepare_shared_file_upload',
          privateSource: true,
          sessionId,
          presenterToken,
          fileName: file.name,
          fileSize: file.size,
        }, '無法準備檔案上傳。')
        const { error: uploadError } = await supabase.storage
          .from(prepared.bucket as string)
          .uploadToSignedUrl(prepared.storagePath as string, prepared.uploadToken as string, file, {
            contentType: file.type || 'application/octet-stream',
            upsert: false,
          })
        if (uploadError) throw uploadError
        await callPresenter({
          action: 'submit_shared_file',
          privateSource: true,
          sessionId,
          presenterToken,
          storagePath: prepared.storagePath,
          fileName: file.name,
          mimeType: file.type,
          fileSize: file.size,
        }, '檔案上傳失敗。')
      }
      await refreshSharedFiles()
    } finally {
      setBusy(false)
    }
  }

  async function setSharedFileDownload(fileId: string, downloadable: boolean) {
    await callPresenter({
      action: 'set_shared_file_download', sessionId, presenterToken: requirePresenterToken(), fileId, downloadable,
    }, '檔案下載設定失敗。')
    setSharedFiles(current => current.map(file => file.id === fileId ? { ...file, downloadable } : file))
  }

  async function deleteSharedFile(fileId: string) {
    const presenterToken = requirePresenterToken()
    setBusy(true)
    try {
      await callPresenter({ action: 'delete_shared_file', sessionId, presenterToken, fileId }, '移除檔案失敗。')
      await refreshSharedFiles()
    } finally {
      setBusy(false)
    }
  }

  // Every upload in the session, not just the question the modal happens to be
  // on: the result panel shows whichever upload question the presenter selected.
  const refreshFileResponses = useCallback(async () => {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) return
    const { data } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'get_file_responses', sessionId, presenterToken },
    })
    setFileResponses((data?.responses || []) as FileResponse[])
  }, [sessionId])

  useEffect(() => {
    if (question?.type !== 'file_upload' && question?.type !== 'drawing') return
    void refreshFileResponses()
    if (question.status !== 'active') return
    // Skipped while a mark is in flight: a reply issued before the mark landed
    // would put the row back to 「尚未批改」 for a beat.
    const timer = window.setInterval(() => {
      if (!markingRef.current) void refreshFileResponses()
    }, 10_000)
    return () => window.clearInterval(timer)
  }, [question?.id, question?.status, question?.type, refreshFileResponses])

  useEffect(() => {
    const screenshotId = question?.screenshot_id
    if (!screenshotId) {
      setQuestionScreenshotUrl(null)
      return
    }
    let cancelled = false
    void requireSupabase().from('screenshots').select('public_url').eq('id', screenshotId).maybeSingle()
      .then(({ data }) => { if (!cancelled) setQuestionScreenshotUrl(data?.public_url || null) })
    return () => { cancelled = true }
  }, [question?.screenshot_id])

  useEffect(() => {
    const questionId = question?.id
    setOrderingKey(null)
    if (!questionId || !['ordering', 'matching'].includes(question?.type || '')) {
      setOrderingKey([])
      return
    }
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) return
    let cancelled = false
    void requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'get_ordering_key', sessionId, presenterToken, questionId },
    }).then(({ data }) => {
      if (!cancelled) setOrderingKey((data?.correctValues || []) as string[])
    })
    return () => { cancelled = true }
  }, [question?.id, question?.type, sessionId])

  async function startFileCollect(promptText: string, targetParticipantIds?: string[]) {
    const presenterToken = requirePresenterToken()
    setBusy(true)
    try {
      if (targetParticipantIds) await assertGroupDispatchAvailable(targetParticipantIds)
      const data = await callPresenter({
        action: 'create_file_request', sessionId, presenterToken, promptText, targetParticipantIds,
      }, '無法派送檔案上傳。')
      setCollectQuestion(data.question as Question)
      if (!data?.question) throw new Error('未回傳上傳作答題目。')
      showDispatchedQuestion(data.question as Question)
      setFileResponses([])
      await loadAll()
    } finally {
      setBusy(false)
    }
  }

  async function stopFileCollect() {
    const presenterToken = requirePresenterToken()
    if (!collectQuestion) return
    setBusy(true)
    try {
      await callPresenter({
        action: 'stop_question', sessionId, presenterToken, questionId: collectQuestion.id,
      }, '無法停止收件。')
      setCollectQuestion({ ...collectQuestion, status: 'stopped' })
      await refreshFileResponses()
      await loadAll()
    } finally {
      setBusy(false)
    }
  }

  // One press marks the student, not the file: the backend reads all the pages
  // they sent together and returns every row it touched.
  async function analyzeFileResponse(responseId: string, onlyPending = false) {
    if (markingRef.current || (batchGradingRef.current && !onlyPending)) return []
    const presenterToken = requirePresenterToken()
    setFileBusyId(responseId)
    markingRef.current = true
    try {
      const data = await callPresenter({
        action: 'analyze_file_response', sessionId, presenterToken, responseId, onlyPending,
      }, 'AI 批改失敗。')
      const updated = (data.responses as FileResponse[] | undefined)
        || (data.response ? [data.response as FileResponse] : [])
      if (updated.length) {
        const byId = new Map(updated.map((item) => [item.id, item]))
        setFileResponses((current) => current.map((item) => byId.get(item.id) || item))
      }
      return updated
    } finally {
      setFileBusyId('')
      markingRef.current = false
    }
  }
  async function sendSharedContent(body: string, url: string) {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      setTextDispatchError('這個舊場次沒有講者操作權限，請建立新場次後再試。')
      return
    }

    setBusy(true)
    setTextDispatchError('')
    try {
      const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
        body: { action: 'share_content', sessionId, presenterToken, body, url },
        timeout: 15_000,
      })
      if (error) throw new Error(await edgeFunctionErrorMessage(error, '文字派送失敗。'))
      if (!data?.content) throw new Error(data?.message || '文字派送失敗。')
      returnToClassView()
    } catch (error) {
      const message = error instanceof Error ? error.message : '文字派送失敗。'
      logDiagnostic('shared_content_failed', { sessionId, message })
      setTextDispatchError(message)
    } finally {
      setBusy(false)
    }
  }

  async function endClass() {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      setAnalysisError('這個舊場次沒有講者 AI 權限，請建立新場次後再試。')
      return
    }

    setBusy(true)
    try {
      if (captionConnectionsRef.current.length) await stopCourseRecording()
      if (window.interactDesktop) {
        await window.interactDesktop.openSessionReport(sessionId, true)
      } else {
        window.location.hash = `/session-report/${sessionId}?generate=1`
      }
    } catch (error) {
      setAnalysisError(error instanceof Error ? error.message : '無法開啟課堂報告。')
      setBusy(false)
    }
  }

  async function confirmEndClass() {
    await endClass()
    setEndClassConfirmOpen(false)
  }

  async function closeSessionAndApp() {
    const presenterToken = getPresenterToken(sessionId)
    if (!presenterToken) {
      await window.interactDesktop?.close()
      return
    }

    setClosingSession(true)
    setAnalysisError('')
    try {
      await Promise.race([
        (async () => {
          if (captionConnectionsRef.current.length) await stopCourseRecording()
          await endManagedSession(sessionId, presenterToken)
        })(),
        new Promise<void>((resolve) => window.setTimeout(resolve, 4000)),
      ])
      await window.interactDesktop?.close()
    } catch (error) {
      logDiagnostic('close_backend_failed', { message: error instanceof Error ? error.message : 'End class failed' })
      await window.interactDesktop?.close()
    }
  }

  async function suspendSessionAndCloseApp() {
    setClosingSession(true)
    setAnalysisError('')
    try {
      if (captionConnectionsRef.current.length) {
        await Promise.race([stopCourseRecording(), new Promise<void>((resolve) => window.setTimeout(resolve, 4000))])
      }
      await window.interactDesktop?.close()
    } catch (error) {
      logDiagnostic('close_recording_failed', { message: error instanceof Error ? error.message : 'Recording stop failed' })
      await window.interactDesktop?.close()
    }
  }

  function selectQuestion(questionId: string) {
    setAnalysisError('')
    questionFocus.select(questionId)
    setSelectedQuestionId(questionId)
    void loadAll()
  }

  if (!session) {
    return (
      <main className="center-page">
        <SetupNotice />
        <p className="muted">載入講者頁...</p>
      </main>
    )
  }

  return (
    <main className={`presenter-page${controlsOpen ? ' controls-open' : ''}${settingsOpen ? ' settings-open' : ''}${selectionMode ? ' selecting-capture' : ''}`}>
      {!selectionMode && (
        <aside className="qr-floating">
          <QRCodePanel
            joinUrl={joinUrl}
            onClose={window.interactDesktop ? () => setCloseConfirmOpen(true) : undefined}
            onMinimize={window.interactDesktop ? () => window.interactDesktop?.minimize() : undefined}
            qrInteractionProps={{
              onDoubleClick: (event) => {
                event.preventDefault()
                event.stopPropagation()
                setControlsOpen((current) => !current)
              },
            }}
          />
        </aside>
      )}
      {controlsOpen && (
        <aside className="presenter-controls-overlay" onDoubleClick={(event) => event.stopPropagation()}>
        <PresenterControlPanel
          busy={busy}
          buzzerActive={isBuzzerPending(buzzerEvent)}
          captionError={captionError}
          onlineCount={onlineParticipants.length}
          raisedCount={raisedCount}
          submission={submission}
          onLowerHands={() => void lowerHands()}
          session={session}
          onDrawLottery={drawLottery}
          onStartBuzzer={startBuzzer}
          onToggleAnonymous={() => updateSession({ anonymous_enabled: !session.anonymous_enabled })}
          onToggleDanmaku={() => updateSession({ danmaku_enabled: !session.danmaku_enabled })}
          onCaptureScreen={window.interactDesktop ? captureWindowsScreen : undefined}
          onGenerateExitTicket={generateExitTicket}
          onEndClass={() => setEndClassConfirmOpen(true)}
          onOpenFileTransfer={() => {
            setFileTransferOpen(true)
            void refreshSharedFiles()
          }}
          onOpenTextDispatch={() => {
            setTextDispatchError('')
            setTextDispatchOpen(true)
          }}
          onOpenSettings={openPresenterSettings}
          onOpenRoster={() => void window.interactDesktop?.openRoster(sessionId)}
          onOpenWordCloud={openWordCloud}
          onToggleRecording={toggleCourseRecording}
          onToggleCaptionVisibility={toggleCaptionVisibility}
        />
        {analysisError && !editorOpen && <p className="error presenter-action-error">{analysisError}</p>}
        <QuestionHistory
          activeQuestionId={session.current_question_id}
          answerCounts={answerCounts}
          questions={questions}
          selectedQuestionId={selectedQuestionId}
          onSelect={selectQuestion}
        />
        {question?.type === 'camera_poll' ? <CameraPollResult question={question} /> : question?.type === 'custom_quiz' ? (
          <CustomQuizResult
            onNextRound={nextRound}
            anonymousEnabled={session.anonymous_enabled}
            onlineCount={question.target_participant_ids?.length ?? onlineParticipants.length}
            question={question}
            results={quizResults}
            isCurrentQuestion={question?.id === session.current_question_id}
            onRecallQuestion={recallQuestion}
            onStopQuestion={stopQuestion}
            onResumeQuestion={resumeQuestion}
            onUpdateAnswer={updateCustomQuizAnswer}
          />
        ) : <QuestionResult
          anonymousEnabled={session.anonymous_enabled}
          analysis={analysis}
          analysisBusy={analysisBusy}
          analysisError={analysisError}
          answers={answers}
          audioResponses={audioResponses}
          busy={busy}
          fileBusyId={fileBusyId}
          fileResponses={questionFileResponses}
          gradeProgress={gradeProgress}
          onGradeUploads={(questionId) => void gradePendingFiles(questionId).catch(error => setAnalysisError(String(error)))}
          onGradeRecording={async (questionId, responseId, score) => {
            try {
              await callPresenter({ action: 'grade_recording_manually', sessionId, presenterToken: requirePresenterToken(), questionId, responseId, score }, '無法儲存錄音分數。')
              setAudioResponses(current => current.map(item => item.id === responseId ? { ...item, score, analysis_status: 'success' } : item))
            } catch (error) { setAnalysisError(String(error)) }
          }}
          isCurrentQuestion={question?.id === session.current_question_id}
          onlineCount={resultOnlineCount}
          question={question}
          screenshotUrl={questionScreenshotUrl}
          onAnalyze={analyzeQuestion}
          onStopQuestion={stopQuestion}
          onResumeQuestion={resumeQuestion}
          onAnalyzeFile={(responseId) => void analyzeFileResponse(responseId).catch((error) => {
            setAnalysisError(error instanceof Error ? error.message : 'AI 批改失敗。')
          })}
          onDrawUnanswered={drawUnanswered}
          onDrawOption={drawOption}
          onNextRound={nextRound}
          onRecallQuestion={recallQuestion}
          onSetCorrectAnswer={setCorrectAnswer}
          orderingKey={orderingKey}
          onSetOrderingKey={setOrderingAnswer}
        />}
        {session.exit_ticket_prompt && session.exit_ticket_category && (
          <ExitTicketResult
            anonymousEnabled={session.anonymous_enabled}
            category={session.exit_ticket_category}
            onlineCount={onlineParticipants.length}
            prompt={session.exit_ticket_prompt}
            tickets={exitTickets}
          />
        )}
      </aside>
      )}
      {!window.interactDesktop && session.captions_enabled && (
        <LiveCaptionOverlay
          fontBold={session.caption_font_bold}
          fontSize={session.caption_font_size}
          position={session.caption_position}
          status={session.caption_status}
          text={liveCaptions[resolvedCaptionLanguage(session.caption_display_language, session.caption_source_language)] || ''}
        />
      )}
      {selectionMode && (
        <div
          className="capture-selection-layer"
          onLostPointerCapture={(event) => {
            if (activeSelectionPointerId.current === event.pointerId) cancelSelection()
          }}
          onPointerCancel={(event) => {
            if (activeSelectionPointerId.current === event.pointerId) cancelSelection()
          }}
          onPointerDown={beginSelection}
          onPointerMove={updateSelection}
          onPointerUp={finishSelection}
        >
          <p className="capture-selection-hint">拖曳框選要派送的畫面區域</p>
          {selectionRect && (
            <div
              className="capture-selection-box"
              style={{
                left: selectionRect.x,
                top: selectionRect.y,
                width: selectionRect.width,
                height: selectionRect.height,
              }}
            />
          )}
        </div>
      )}
      <QuestionEditor
        groupRoster={{ sessionId, participants, manual: session.classroom_groups }}
        error={analysisError}
        open={editorOpen}
        previewUrl={capturePreviewUrl}
        onCancel={cancelQuestionEditor}
        onCreate={createScreenshotQuestion}
        onGenerate={(direction) => generateQuestionItems('ordering', direction)}
      />
      <CameraPollCaptureModal
        busy={busy}
        cameraId={selectedCameraId}
        error={cameraPollError}
        gestureMap={cameraPollRequest?.cameraGestureMap || []}
        open={Boolean(cameraPollRequest) && !window.interactDesktop}
        posterMode={cameraPollRequest?.cameraPreset === 'poster'}
        options={cameraPollRequest?.options || []}
        result={cameraPollResult}
        onAnalyze={(imageDataUrl) => void analyzeCameraPoll(imageDataUrl)}
        onCancel={() => {
          if (busy) return
          cancelCameraPoll()
        }}
        onPublish={(result) => void publishCameraPoll(result)}
        onResultChange={setCameraPollResult}
      />
      {fileTransferOpen && (
        <FileTransferModal
          anonymousEnabled={session.anonymous_enabled}
          groupRoster={{ sessionId, participants, manual: session.classroom_groups }}
          busy={busy}
          collectQuestion={collectQuestion}
          fileBusyId={fileBusyId}
          fileResponses={collectFileResponses}
          sharedFiles={sharedFiles}
          onAnalyzeResponse={async (responseId) => { await analyzeFileResponse(responseId) }}
          onGradeUploads={gradePendingFiles}
          gradingUploads={Boolean(gradeProgress)}
          onClose={() => setFileTransferOpen(false)}
          onDeleteSharedFile={deleteSharedFile}
          onRefreshResponses={refreshFileResponses}
          onCreateFileQuiz={createFileQuiz}
          onShareFiles={shareFiles}
          onSetSharedFileDownload={setSharedFileDownload}
          onStartCollect={startFileCollect}
          onStopCollect={stopFileCollect}
        />
      )}
      <TextDispatchModal
        busy={busy}
        error={textDispatchError}
        open={textDispatchOpen}
        onCancel={() => setTextDispatchOpen(false)}
        onSend={sendSharedContent}
      />
      <PresenterSettingsModal
        busy={settingsBusy}
        error={settingsError}
        microphones={microphones}
        cameras={cameras}
        open={settingsOpen}
        selectedMicrophoneId={selectedMicrophoneId}
        selectedCameraId={selectedCameraId}
        session={session}
        onClose={() => {
          if (!settingsBusy) setSettingsOpen(false)
        }}
        onRefreshDevices={() => void refreshMediaDevices()}
        onSave={(settings, microphoneId, cameraId) => void savePresenterSettings(settings, microphoneId, cameraId)}
      />
      <ConfirmDialog
        busy={busy}
        confirmLabel="下課並產生報告"
        description={`「${session.title}」會停止互動，學員將看到課程已結束；課堂資料、派送內容與分析都會保留。`}
        open={endClassConfirmOpen}
        title="確定要下課並產生報告？"
        onCancel={() => {
          if (!busy) setEndClassConfirmOpen(false)
        }}
        onConfirm={confirmEndClass}
      />
      <ConfirmDialog
        busy={closingSession}
        confirmLabel="結束課程並離開"
        description={`暫時中止只會關閉講師程式，場次與資料保持原狀，可從「管理場次」重新加入。選擇結束課程後，學員會看到課程已結束，資料保留但不產生 AI 課程總結。`}
        open={closeConfirmOpen}
        secondaryLabel="暫時中止"
        title={`要如何離開「${session.title}」？`}
        onCancel={() => {
          if (!closingSession) setCloseConfirmOpen(false)
        }}
        onConfirm={closeSessionAndApp}
        onSecondary={suspendSessionAndCloseApp}
      />
      {!window.interactDesktop && <LotteryOverlay event={lotteryEvent} onSelect={selectLotteryCandidate} />}
      {!window.interactDesktop && (
        <BuzzerOverlay
          event={buzzerEvent}
          onClose={cancelBuzzer}
          onStart={buzzerEvent ? () => activateBuzzer(buzzerEvent.id) : undefined}
        />
      )}
    </main>
  )
}
