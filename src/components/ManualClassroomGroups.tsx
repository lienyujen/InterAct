import { useState } from 'react'
import { Dices, Plus, Send, Square, X } from 'lucide-react'
import type { ClassroomGroup, ClassroomGroupState, Participant } from '../types'
import { playfulGroupName, readClassroomGroups } from '../lib/classroomGroups'
import { requireSupabase } from '../lib/supabase'
import { getPresenterToken } from '../lib/presenterAuth'
import { edgeFunctionErrorMessage } from '../lib/functionErrors'

export function ManualClassroomGroups({ sessionId, participants, onlineIds, state, onUpdate }: {
  sessionId: string
  participants: Participant[]
  onlineIds: string[]
  state?: ClassroomGroupState | null
  onUpdate: (state: ClassroomGroupState) => void
}) {
  const [name, setName] = useState('')
  const [count, setCount] = useState('2')
  const [allowCustom, setAllowCustom] = useState(false)
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const groups = state?.groups || []
  const legacy = !state ? readClassroomGroups(sessionId, 'manual') : {}
  const hasLegacy = Object.keys(legacy).length > 0

  async function change(operation: string, fields: Record<string, unknown> = {}) {
    const { data, error } = await requireSupabase().functions.invoke('presenter-action', {
      body: { action: 'change_classroom_groups', sessionId, presenterToken: getPresenterToken(sessionId), operation, change: fields },
    })
    if (error || !data?.groups) throw new Error(await edgeFunctionErrorMessage(error, '無法更新分組，請確認 Supabase 已更新。'))
    const next = data.groups as ClassroomGroupState
    onUpdate(next)
    return next
  }

  async function run(work: () => Promise<unknown>) {
    setBusy(true)
    setError('')
    try { await work() }
    catch (caught) { setError(caught instanceof Error ? caught.message : '無法更新分組。') }
    finally { setBusy(false) }
  }

  function add() {
    if (!name.trim()) return
    void run(async () => {
      if (hasLegacy) await change('import', { legacy })
      await change('add', { name })
      setName('')
    })
  }

  function generate() {
    void run(async () => {
      let current = groups
      if (hasLegacy) current = (await change('import', { legacy })).groups
      const used = current.map(group => group.name)
      const generated = Array.from({ length: Math.max(0, Number(count) - current.length) }, () => {
        const group = playfulGroupName(used)
        used.push(group.name)
        return group
      })
      if (generated.length) await change('generate', { groups: generated })
    })
  }

  function rename(group: ClassroomGroup, newName: string) {
    if (!newName.trim()) return
    void run(async () => {
      if (newName.trim() !== group.name) await change('rename', { id: group.id, name: newName })
      setEditing(null)
    })
  }

  return (
    <section className="manual-classroom-groups">
      <h2>手動分組</h2>
      <div className="group-dispatch-options">
        <label>組數 <input type="number" min="1" max="100" value={count} onChange={event => setCount(event.target.value)} /></label>
        <button type="button" className="ghost-button" disabled={busy || !Number.isInteger(Number(count)) || Number(count) <= groups.length || Number(count) > 100} onClick={generate}>
          <Dices size={16} />產生組名
        </button>
      </div>
      <input aria-label="新組別名稱" placeholder="也可以自行輸入組名" maxLength={32} value={name} onChange={event => setName(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !busy) add() }} />
      <div className="group-dispatch-options">
        <button type="button" className="ghost-button" disabled={busy || !name.trim()} onClick={add}><Plus size={16} />新增組別</button>
        {state?.round ? (
          <button type="button" disabled={busy} onClick={() => void run(() => change('close'))}><Square size={14} />停止自選</button>
        ) : (
          <button type="button" disabled={busy || (!groups.length && !allowCustom && !hasLegacy)} onClick={() => void run(async () => {
            if (hasLegacy) await change('import', { legacy })
            await change('open', { allowCustom })
          })}>
            <Send size={16} />派送自選
          </button>
        )}
      </div>
      {state?.round
        ? <p className="muted">學員自選中{state.allowCustom ? ' · 可自訂組名' : ''}</p>
        : <label className="group-dispatch-option"><input type="checkbox" checked={allowCustom} onChange={event => setAllowCustom(event.target.checked)} /><span>允許學員自訂組名</span></label>}
      {hasLegacy && <button type="button" className="ghost-button" disabled={busy} onClick={() => void run(() => change('import', { legacy }))}>匯入此裝置的舊組別</button>}
      {error && <p className="error" role="alert">{error}</p>}
      {groups.length > 0 && (
        <ul className="manual-group-list">{groups.map(group => (
          <li key={group.id}>
            <span aria-hidden="true">{group.icon}</span>
            {editing?.id === group.id ? (
              <input aria-label="編輯組名" autoFocus maxLength={32} value={editing.name} onChange={event => setEditing({ id: group.id, name: event.target.value })}
                onKeyDown={event => {
                  if (event.key === 'Enter' && !busy) rename(group, editing.name)
                  if (event.key === 'Escape') setEditing(null)
                }} onBlur={() => { if (!busy) rename(group, editing.name) }} />
            ) : (
              <button type="button" className="manual-group-name" disabled={busy} title="按一下修改組名" onClick={() => setEditing(group)}>
                {group.name}
              </button>
            )}
            <small>{participants.filter(member => state?.members[member.id] === group.id).length} 人</small>
            <button type="button" className="icon-button ghost-button" title="換個組名" aria-label={`重新產生 ${group.name} 的組名`} disabled={busy}
              onClick={() => void run(() => change('rename', { id: group.id, ...playfulGroupName(groups.map(item => item.name)) }))}><Dices size={15} /></button>
            <button type="button" className="icon-button ghost-button" title="移除組別" aria-label={`移除 ${group.name}`} disabled={busy}
              onClick={() => void run(() => change('remove', { id: group.id }))}><X size={15} /></button>
          </li>
        ))}</ul>
      )}
      {groups.length > 0 && (
        <div className="manual-group-members">
          {participants.map(member => (
            <label key={member.id}>
              <span>{member.name}{!onlineIds.includes(member.id) && <small>離線</small>}</span>
              <select aria-label={`${member.name} 的組別`} disabled={busy} value={state?.members[member.id] || ''}
                onChange={event => void run(() => change('assign', { participantId: member.id, id: event.target.value || null }))}>
                <option value="">未分組</option>
                {groups.map(group => <option key={group.id} value={group.id}>{group.icon} {group.name}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
    </section>
  )
}
