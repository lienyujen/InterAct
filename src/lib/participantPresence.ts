import { requireSupabase } from './supabase'
import type { Participant } from '../types'

// Reports that a student is still here, and how long the page spent in the
// background. Without this last_seen_at keeps the value it was given at join,
// which made the report's "last activity" column a copy of the join time.
const HEARTBEAT_MS = 45_000

type Args = {
  sessionId: string
  participantId: string
  participantToken: string
  captureRevision?: () => number
  onIdentityChange?: (participantId: string) => void
  onParticipantState?: (state: Partial<Participant>, revision: number) => void
}

export function trackParticipantPresence({ sessionId, participantId, participantToken, captureRevision, onIdentityChange, onParticipantState }: Args) {
  let hiddenSince = document.visibilityState === 'hidden' ? Date.now() : 0
  let unreportedMs = 0
  let stopped = false
  let sending = false
  let finalPending = false
  let finalSent = false
  let lastSentAt = -Infinity
  let returnTimer: number | undefined
  // Restarts whenever they leave, so it measures one unbroken stretch of
  // attention rather than the total time they happened to be present.
  let focusedSince = document.visibilityState === 'visible' ? Date.now() : 0

  const settle = () => {
    if (!hiddenSince) return
    unreportedMs += Date.now() - hiddenSince
    hiddenSince = 0
  }

  const send = async (keepalive = false) => {
    if (keepalive && finalSent) return
    if (sending) {
      if (keepalive) finalPending = true
      return
    }
    sending = true
    if (keepalive) finalSent = true
    lastSentAt = Date.now()
    settle()
    const unfocusedMs = unreportedMs
    unreportedMs = 0
    const focusStreakMs = focusedSince ? Date.now() - focusedSince : 0
    const revision = captureRevision?.() || 0
    try {
      const { data, error } = await requireSupabase().functions.invoke('participant-action', {
        timeout: 10_000,
        body: { action: 'heartbeat', sessionId, participantId, participantToken, unfocusedMs, focusStreakMs },
        ...(keepalive ? { headers: { 'keep-alive': 'true' } } : {}),
      })
      // Put it back rather than lose it, so a dropped beat does not understate
      // how long the student was away.
      if (error) unreportedMs += unfocusedMs
      else if (!stopped && data?.replacementParticipantId) onIdentityChange?.(data.replacementParticipantId)
      else if (!stopped && data?.participantState?.id === participantId) onParticipantState?.(data.participantState, revision)
    } catch {
      unreportedMs += unfocusedMs
    } finally {
      sending = false
    }
    if (document.visibilityState === 'hidden' && !hiddenSince) hiddenSince = Date.now()
    if (finalPending) {
      finalPending = false
      void send(true)
    }
  }

  const onVisibility = () => {
    window.clearTimeout(returnTimer)
    if (document.visibilityState === 'hidden') {
      if (!hiddenSince) hiddenSince = Date.now()
      focusedSince = 0
      return
    }
    settle()
    focusedSince = Date.now()
    // Report as soon as they come back, so a long absence is not held until the
    // next beat — or lost entirely if they close the tab first.
    if (navigator.onLine === false) return
    const delay = 5000 - (Date.now() - lastSentAt)
    if (delay > 0) {
      returnTimer = window.setTimeout(() => { if (!stopped && navigator.onLine !== false) void send() }, delay)
    } else void send()
  }
  const onPageShow = () => { finalSent = false }

  const timer = window.setInterval(() => { if (!stopped && navigator.onLine !== false && document.visibilityState !== 'hidden') void send() }, HEARTBEAT_MS + Math.random() * 15_000)
  const onPageHide = () => { if (!stopped) void send(true) }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('pagehide', onPageHide)
  window.addEventListener('pageshow', onPageShow)
  const initialTimer = window.setTimeout(() => {
    if (!stopped && navigator.onLine !== false && document.visibilityState !== 'hidden') void send()
  }, 5000 + Math.random() * 10000)

  return () => {
    stopped = true
    window.clearInterval(timer)
    window.clearTimeout(initialTimer)
    window.clearTimeout(returnTimer)
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('pagehide', onPageHide)
    window.removeEventListener('pageshow', onPageShow)
    void send(true)
  }
}
