import { useEffect, useMemo, useState } from 'react'
import type { ClassroomGroupState, Participant } from '../types'
import { readClassroomGroups, saveClassroomGroups, splitClassroomByScore, splitClassroomRandomly } from '../lib/classroomGroups'
import { loadClassroomGroupScores } from '../lib/classroomGroupScores'
import type { ClassroomGroups } from '../lib/classroomGroups'

export type GroupDispatchRoster = { sessionId: string; participants: Participant[]; manual?: ClassroomGroupState | null }
type Mode = 'manual' | 'score' | 'random'

export function GroupDispatchPicker({ roster, onChange }: {
  roster: GroupDispatchRoster
  onChange: (ids: string[] | undefined) => void
}) {
  const { sessionId, participants } = roster
  const [mode, setMode] = useState<Mode | ''>('')
  const [savedGroups, setGroups] = useState<ClassroomGroups>({})
  const [selected, setSelected] = useState<string[]>([])
  const [count, setCount] = useState('2')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const members = useMemo(() => participants.filter(participant => !participant.removed_at), [participants])
  const manual = mode === 'manual' ? roster.manual : null
  const groups = useMemo(() => manual ? Object.fromEntries(manual.groups.map(group => [
    group.id, Object.keys(manual.members).filter(id => manual.members[id] === group.id),
  ])) : savedGroups, [manual, savedGroups])
  const preview = useMemo(() => {
    const chosenIds = new Set(selected.flatMap(name => groups[name] || []))
    return members.filter(participant => chosenIds.has(participant.id))
  }, [groups, members, selected])

  useEffect(() => {
    if (mode !== 'manual') return
    function refresh() { setGroups(readClassroomGroups(sessionId, 'manual')) }
    window.addEventListener('storage', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('storage', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [mode, sessionId])

  useEffect(() => {
    if (!mode) return
    onChange(preview.map(participant => participant.id))
  }, [mode, onChange, preview])

  async function chooseMode(next: Mode | '') {
    setMode(next)
    setSelected([])
    setError('')
    setLoading(false)
    setGroups(next === 'manual' || next === 'random' ? readClassroomGroups(sessionId, next) : {})
    onChange(next ? [] : undefined)
    if (next !== 'score') return
    setLoading(true)
    try {
      setGroups(splitClassroomByScore(await loadClassroomGroupScores(sessionId, members)))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '無法讀取本場分數。')
    } finally {
      setLoading(false)
    }
  }

  function randomize() {
    const next = splitClassroomRandomly(members, Number(count))
    if (!Object.keys(next).length) {
      setError(`請輸入 1 到 ${members.length} 之間的整數組數。`)
      return
    }
    setError('')
    setSelected([])
    onChange([])
    setGroups(next)
    try {
      saveClassroomGroups(sessionId, 'random', next)
    } catch {
      setError('這次分組仍可派送，但無法儲存到這部裝置。')
    }
  }

  return (
    <fieldset className="group-dispatch">
      <legend>派送對象</legend>
      <label>
        <select aria-label="派送對象" disabled={loading} value={mode} onChange={event => void chooseMode(event.target.value as Mode | '')}>
          <option value="">全班</option>
          <option value="score">分組派題 · 分數前後半</option>
          <option value="manual">分組派題 · 手動組別</option>
          <option value="random">分組派題 · 隨機組別</option>
        </select>
      </label>
      {mode === 'random' && (
        <div className="group-dispatch-options">
          <label>組數 <input type="number" min={1} max={members.length} value={count} onChange={event => setCount(event.target.value)} /></label>
          <button type="button" className="ghost-button" disabled={!members.length} onClick={randomize}>
            {Object.keys(groups).length ? '重新隨機分組' : '產生隨機組別'}
          </button>
        </div>
      )}
      {loading && <p className="muted">正在讀取本場分數…</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {mode === 'manual' && !Object.keys(groups).length && <p className="muted">請先到教師端的名單視窗建立手動組別。</p>}
      {mode === 'manual' && Object.keys(groups).length > 0 && (
        <p className="muted">尚未分組 {members.filter(member => !Object.values(groups).some(ids => ids.includes(member.id))).length} 人</p>
      )}
      {mode && <div className="group-dispatch-choices">{Object.entries(groups).map(([name, ids]) => {
        const group = manual?.groups.find(item => item.id === name)
        const size = members.filter(member => ids.includes(member.id)).length
        return (
          <label className="group-dispatch-option" key={name}>
            <input type="checkbox" disabled={!size} checked={selected.includes(name)}
              onChange={event => setSelected(current => event.target.checked ? [...current, name] : current.filter(value => value !== name))} />
            <span>{group ? group.icon + ' ' + group.name : name}<small>（{size} 人）</small></span>
          </label>
        )
      })}</div>}
      {mode && (
        <div className="group-dispatch-preview" aria-live="polite">
          <strong>派送預覽 · {preview.length} 人（含離線）</strong>
          {preview.length ? <ul>{preview.map(member => <li key={member.id}>{member.name}</li>)}</ul>
            : <p className="muted">請勾選至少一個有學員的組別。</p>}
        </div>
      )}
    </fieldset>
  )
}
