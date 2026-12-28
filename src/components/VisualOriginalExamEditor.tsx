import { useState } from 'react'
import type { PointerEvent } from 'react'
import type { ExamRegion, OriginalExam } from '../../supabase/functions/_shared/original-exam'
import { blankSlot, type VisualBlock, type VisualSlot } from '../lib/visualOriginalExam'

function RegionEditor({ pages, regions, onChange }: {
  pages: OriginalExam['pages']
  regions: ExamRegion[]
  onChange: (regions: ExamRegion[]) => void
}) {
  const [pageNumber, setPageNumber] = useState(regions[0]?.page || pages[0]?.number)
  const [replace, setReplace] = useState<number | null>(null)
  const [start, setStart] = useState<{ x: number; y: number } | null>(null)
  const [box, setBox] = useState<ExamRegion | null>(null)
  const page = pages.find(entry => entry.number === pageNumber)
  if (!page) return null

  function point(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect()
    const bound = (value: number) => Math.max(0, Math.min(1, value))
    return { x: bound((event.clientX - bounds.left) / bounds.width), y: bound((event.clientY - bounds.top) / bounds.height) }
  }
  function nextBox(from: NonNullable<typeof start>, to: NonNullable<typeof start>) {
    return { page: pageNumber, x: Math.min(from.x, to.x), y: Math.min(from.y, to.y),
      width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) }
  }

  return <div className="exam-region-editor">
    <label>原卷頁面
      <select value={pageNumber} onChange={event => { setPageNumber(Number(event.target.value)); setReplace(null) }}>
        {pages.map(entry => <option key={entry.number} value={entry.number}>第 {entry.number} 頁</option>)}
      </select>
    </label>
    <p className="muted">{replace === null ? '在原頁拖曳補框。跨欄或跨頁的部分可另框。' : `在原頁拖曳以重畫第 ${replace + 1} 框。`}</p>
    <div className="exam-region-canvas" onPointerDown={event => {
      if (event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      setStart(point(event))
    }} onPointerMove={event => { if (start) setBox(nextBox(start, point(event))) }}
    onPointerCancel={() => { setStart(null); setBox(null) }}
    onPointerUp={event => {
      if (!start) return
      const region = nextBox(start, point(event))
      if (region.width >= .012 && region.height >= .012) {
        onChange(replace === null ? [...regions, region] : regions.map((entry, index) => index === replace ? region : entry))
        setReplace(null)
      }
      setStart(null)
      setBox(null)
    }}>
      <img alt={`原卷第 ${page.number} 頁`} src={page.image} draggable={false} />
      {[...regions, ...(box ? [box] : [])].map((region, index) => region.page === pageNumber &&
        <span key={index} className={replace === index ? 'is-replacing' : ''} style={{ left: `${region.x * 100}%`,
          top: `${region.y * 100}%`, width: `${region.width * 100}%`, height: `${region.height * 100}%` }}>
          {index < regions.length && index + 1}
        </span>)}
    </div>
    <div className="exam-visual-actions">
      {regions.map((region, index) => <div className="exam-visual-actions" key={index}>
        <button className="ghost-button" type="button" onClick={() => { setPageNumber(region.page); setReplace(index) }}>重畫第 {index + 1} 框</button>
        <button className="ghost-button" type="button" disabled={regions.length <= 1} onClick={() => {
          onChange(regions.filter((_, i) => i !== index)); setReplace(null)
        }}>移除第 {index + 1} 框</button>
      </div>)}
    </div>
  </div>
}

export function VisualOriginalExamEditor({ blocks, pages, onChange }: {
  blocks: VisualBlock[]
  pages: OriginalExam['pages']
  onChange: (blocks: VisualBlock[]) => void
}) {
  const [editing, setEditing] = useState('')
  const total = blocks.flatMap(block => block.slots).reduce((sum, slot) => sum + slot.points, 0)
  return <div className="original-exam-preview">
    <p>{blocks.length} 題・{blocks.flatMap(block => block.slots).length} 個作答欄・共 {total} 分</p>
    <button className="ghost-button" type="button" onClick={() => {
      const id = crypto.randomUUID()
      onChange([...blocks, { id, number: String(blocks.length + 1), section: '', slots: [blankSlot()],
        regions: [{ page: pages[0].number, x: .05, y: .05, width: .9, height: .2 }] }])
      setEditing(id)
    }}>補框新增題目</button>
    {blocks.map((block, at) => {
      const edit = (changes: Partial<VisualBlock>) => onChange(blocks.map((entry, index) => index === at ? { ...entry, ...changes } : entry))
      return <fieldset key={block.id}>
        <legend>原卷 {block.section && `第 ${block.section} 大題・`}第 {block.number} 小題</legend>
        <div className="exam-visual-actions">
          <label>大題<input value={block.section} maxLength={10} onChange={event => edit({ section: event.target.value })} /></label>
          <label>小題<input value={block.number} maxLength={10} required onChange={event => edit({ number: event.target.value })} /></label>
        </div>
        {block.review && <p role="status" className="muted">{block.review}</p>}
        {block.regions.map((region, index) => {
          const page = pages.find(entry => entry.number === region.page)
          return page && <div key={index} className="original-exam-figure"
            style={{ aspectRatio: page.width * region.width / (page.height * region.height) }}>
            <img src={page.image} loading="lazy" alt={`原卷第 ${region.page} 頁，題目範圍 ${index + 1}`}
              style={{ width: `${100 / region.width}%`, left: `${-100 * region.x / region.width}%`, top: `${-100 * region.y / region.height}%` }} />
          </div>
        })}
        <div className="exam-visual-actions">
          <button className="ghost-button" type="button" onClick={() => setEditing(editing === block.id ? '' : block.id)}>
            {editing === block.id ? '完成框選' : '調整題目範圍'}
          </button>
          <button className="ghost-button" type="button" onClick={() => edit({ slots: [...block.slots, blankSlot()] })}>新增作答格</button>
          <button className="ghost-button" type="button"
            onClick={() => edit({ slots: [{ ...blankSlot(block.slots.reduce((sum, slot) => sum + slot.points, 0) || 1), mode: 'handwriting', reviewOnly: true }] })}>整題電寫收卷</button>
          <button className="ghost-button" type="button" onClick={() => onChange(blocks.filter(entry => entry.id !== block.id))}>移除此題</button>
        </div>
        {editing === block.id && <RegionEditor pages={pages} regions={block.regions} onChange={regions => edit({ regions })} />}
        {block.slots.map((slot, index) => {
          const update = (changes: Partial<VisualSlot>) => edit({ slots: block.slots.map((entry, i) => i === index ? { ...entry, ...changes } : entry) })
          return <div key={index} className="exam-slot-editor">
            <div className="exam-visual-actions">
              <label>作答格 {index + 1}
                <select value={slot.mode} onChange={event => update({ mode: event.target.value as VisualSlot['mode'], answers: [], reviewOnly: false })}>
                  <option value="numeric">數字填充</option><option value="text">簡答</option><option value="choice">單選</option>
                  <option value="checks">複選</option><option value="handwriting">電寫或拍照</option>
                </select>
              </label>
              <label>配分<input required type="number" min=".01" step=".01" value={slot.points}
                onChange={event => update({ points: Number(event.target.value) })} /></label>
              <button className="ghost-button" type="button" onClick={() => edit({ slots: block.slots.filter((_, i) => i !== index) })}>移除作答格</button>
            </div>
            <label>作答提示（選填）<input value={slot.label} maxLength={80} onChange={event => update({ label: event.target.value })} /></label>
            {['choice', 'checks'].includes(slot.mode) && <label>選項（每行一個）
              <textarea value={slot.options.join('\n')} onChange={event => update({ options: event.target.value.split('\n') })} />
            </label>}
            {slot.mode === 'handwriting' && <label className="multi-select-setting"><input type="checkbox" checked={slot.reviewOnly === true}
              onChange={event => update({ reviewOnly: event.target.checked })} />本格只收件，由教師檢視</label>}
            {!slot.reviewOnly && <label>參考答案（每行一個）<textarea value={slot.answers.join('\n')} onChange={event => update({ answers: event.target.value.split('\n') })} /></label>}
            {!slot.reviewOnly && ['text', 'handwriting'].includes(slot.mode) && <label>評分準則<textarea value={slot.rubric} onChange={event => update({ rubric: event.target.value })} /></label>}
          </div>
        })}
      </fieldset>
    })}
  </div>
}
