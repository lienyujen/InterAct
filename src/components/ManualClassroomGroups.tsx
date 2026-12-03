import { useState } from 'react'
import type { Participant } from '../types'
import { readClassroomGroups, saveClassroomGroups } from '../lib/classroomGroups'
import type { ClassroomGroups } from '../lib/classroomGroups'

export function ManualClassroomGroups({ sessionId, participants, onlineIds }: {
  sessionId: string; participants: Participant[]; onlineIds: string[]
}) {
  const [groups, setGroups] = useState(() => readClassroomGroups(sessionId, 'manual'))
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const names = Object.keys(groups)
  const groupFor = (id: string) => names.find(group => groups[group].includes(id)) || ''

  function save(next: ClassroomGroups) {
    try {
      saveClassroomGroups(sessionId, 'manual', next)
      setGroups(next)
      setError('')
      return true
    } catch {
      setError('無法儲存手動組別。')
      return false
    }
  }

  function add() {
    const label = name.trim()
    if (!label || names.includes(label)) return
    if (save({ ...groups, [label]: [] })) setName('')
  }

  function assign(id: string, selected: string) {
    save(Object.fromEntries(names.map(group => [group, [
      ...groups[group].filter(member => member !== id),
      ...(group === selected ? [id] : []),
    ]])))
  }

  return (
    <section className="manual-classroom-groups">
      <h2>手動分組</h2>
      <div className="group-dispatch-options">
        <input aria-label="新組別名稱" placeholder="新組別名稱" maxLength={32} value={name} onChange={event => setName(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') add() }} />
        <button type="button" disabled={!name.trim() || names.includes(name.trim())} onClick={add}>新增組別</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <ul>{names.map(group => (
        <li key={group}>{group}（{participants.filter(member => groupFor(member.id) === group).length} 人）{' '}
          <button type="button" className="ghost-button" onClick={() => save(Object.fromEntries(Object.entries(groups).filter(([key]) => key !== group)))}>
            移除組別
          </button>
        </li>
      ))}</ul>
      {names.length > 0 && (
        <div className="manual-group-members">
          {participants.map(member => (
            <label key={member.id}>
              <span>{member.name}{onlineIds.includes(member.id) ? '' : '（離線）'}</span>
              <select aria-label={`${member.name} 的組別`} value={groupFor(member.id)} onChange={event => assign(member.id, event.target.value)}>
                <option value="">未分組</option>
                {names.map(group => <option key={group}>{group}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}
      <p className="muted">組別儲存在此教師裝置，包含本場已加入的離線學員。</p>
    </section>
  )
}
