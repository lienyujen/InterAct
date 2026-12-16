import type { Session } from '../types'
import { getPresenterToken, listPresenterCredentials, removePresenterToken, savePresenterToken } from './presenterAuth'
import { requireSupabase } from './supabase'
import { hasOwnerKey } from './ownerKey'

export type ManagedSession = Pick<Session, 'id' | 'title' | 'code' | 'status' | 'created_at' | 'ended_at'>

async function functionErrorMessage(error: unknown, fallback: string) {
  if (!(error instanceof Error)) return fallback
  const response = (error as Error & { context?: Response }).context
  if (!response) return error.message || fallback
  try {
    const body = await response.clone().json()
    if (typeof body?.message === 'string') return body.message
  } catch {
    // Use the SDK message when the Edge Function response is not JSON.
  }
  return error.message || fallback
}

export async function listManagedSessions() {
  const credentials = listPresenterCredentials()
  if (!credentials.length && !hasOwnerKey()) return []

  const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
    body: { action: 'list_sessions', credentials },
  })
  if (error) throw new Error(await functionErrorMessage(error, '無法讀取場次清單。'))
  return (data?.sessions || []) as ManagedSession[]
}

export async function endManagedSession(sessionId: string, presenterToken?: string | null) {
  const { error } = await requireSupabase().functions.invoke('presenter-action', {
    body: presenterToken ? { action: 'end_session', sessionId, presenterToken } : { action: 'end_session', sessionId },
  })
  if (error) throw new Error(await functionErrorMessage(error, '無法關閉場次。'))
}

export async function resumeManagedSession(sessionId: string) {
  const presenterToken = getPresenterToken(sessionId)
  const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
    body: { action: 'resume_session', sessionId, presenterToken },
  })
  if (error) {
    const message = await functionErrorMessage(error, '無法接手這個場次。')
    if (message === '不支援的講者操作。') {
      if (presenterToken) return
      throw new Error('Supabase 尚未支援跨電腦接手。請先在新版的系統設定執行自動部署。')
    }
    throw new Error(message)
  }
  if (typeof data?.presenterToken !== 'string' || !data.presenterToken) {
    throw new Error('接手場次時沒有取得講者權限。')
  }
  savePresenterToken(sessionId, data.presenterToken)
}

export async function deleteManagedSession(sessionId: string, presenterToken?: string | null) {
  const { error } = await requireSupabase().functions.invoke('presenter-action', {
    body: presenterToken ? { action: 'delete_session', sessionId, presenterToken } : { action: 'delete_session', sessionId },
  })
  if (error) throw new Error(await functionErrorMessage(error, '無法永久移除場次。'))
  removePresenterToken(sessionId)
}
