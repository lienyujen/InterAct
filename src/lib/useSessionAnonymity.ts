import { useEffect, useState } from 'react'
import { requireSupabase } from './supabase'

export function useSessionAnonymity(sessionId: string, view: string) {
  const [state, setState] = useState<{ sessionId: string; anonymous: boolean } | null>(null)
  useEffect(() => {
    if (!sessionId) return
    const supabase = requireSupabase()
    let active = true
    let revision = 0
    const apply = (anonymous: boolean) => setState({ sessionId, anonymous })
    const read = async () => {
      const started = ++revision
      try {
        const { data, error } = await supabase.from('sessions').select('anonymous_enabled').eq('id', sessionId).maybeSingle()
        if (active && started === revision) apply(error || !data ? true : data.anonymous_enabled !== false)
      } catch {
        if (active && started === revision) apply(true)
      }
    }
    apply(true)
    const channel = supabase.channel(`review-anonymous:${sessionId}:${view}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'sessions', filter: `id=eq.${sessionId}` }, ({ new: row }) => {
        if (!active || typeof row.anonymous_enabled !== 'boolean') return
        revision++
        apply(row.anonymous_enabled)
      })
      .subscribe(status => {
        if (!active) return
        if (status === 'SUBSCRIBED') void read()
        else { revision++; apply(true) }
      })
    return () => { active = false; void supabase.removeChannel(channel) }
  }, [sessionId, view])
  return state?.sessionId === sessionId ? state.anonymous : true
}
