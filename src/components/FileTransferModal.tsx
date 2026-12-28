import { GroupDispatchPicker } from './GroupDispatchPicker'
import type { GroupDispatchRoster } from './GroupDispatchPicker'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { DragEvent } from 'react'
import { Download, Maximize2, FileUp, FolderUp, LoaderCircle, Send, Sparkles, Square, Trash2, Upload, X } from 'lucide-react'
import { downloadHref } from '../lib/fileLinks'
import { isAnalyzableFile, quizSettingsFrom } from '../lib/customQuiz'
import { TimingRow } from './TimingRow'
import { ANSWER_PRESETS } from '../lib/questionTiming'
import { CustomQuizFields } from './CustomQuizFields'
import type { CustomQuizSettings, QuizSourceMode } from '../lib/customQuiz'
import type { FileResponse, Question, QuizRequestedType, SharedFile } from '../types'
import { previewOriginalExam, publishOriginalExam } from '../lib/originalExamDispatch'
import { getPresenterToken } from '../lib/presenterAuth'
import { originalExamNeedsAnswer } from '../../supabase/functions/_shared/original-exam-draft'
import type { OriginalExamPreview } from '../lib/originalExamParser'
import { flattenVisualExam } from '../lib/visualOriginalExam'
import { VisualOriginalExamEditor } from './VisualOriginalExamEditor'

type Tab = 'share' | 'collect'

type Props = {
  busy: boolean
  anonymousEnabled: boolean
  sharedFiles: SharedFile[]
  onSetSharedFileDownload: (fileId: string, downloadable: boolean) => Promise<void>
  collectQuestion: Question | null
  fileResponses: FileResponse[]
  fileBusyId: string
  onClose: () => void
  onShareFiles: (files: File[]) => Promise<void>
  onDeleteSharedFile: (fileId: string) => Promise<void>
  groupRoster: GroupDispatchRoster
  onStartCollect: (promptText: string, targetParticipantIds?: string[]) => Promise<void>
  onStopCollect: () => Promise<void>
  onRefreshResponses: () => Promise<void>
  onAnalyzeResponse: (responseId: string) => Promise<void>
  onGradeUploads: (questionId: string) => Promise<void>
  gradingUploads: boolean
  onCreateFileQuiz: (fileId: string, settings: CustomQuizSettings, targetParticipantIds?: string[]) => Promise<void>
  onOriginalExamPublished: (question: Question) => void
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function isImage(mimeType: string, name: string) {
  return mimeType.startsWith('image/') || /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(name)
}

const analysisLabels: Record<FileResponse['analysis_status'], string> = {
  pending: '尚未批改',
  analyzing: '批改中...',
  success: '已批改',
  failed: '批改失敗',
  unsupported: 'AI 無法讀取此格式',
}

const verdictLabels: Record<string, string> = {
  correct: '正確',
  partial: '部分正確',
  incorrect: '不正確',
  unscored: '未評分',
}

export function FileTransferModal({
  busy,
  anonymousEnabled,
  sharedFiles,
  onSetSharedFileDownload,
  collectQuestion,
  fileResponses,
  fileBusyId,
  onClose,
  onShareFiles,
  onDeleteSharedFile,
  groupRoster,
  onStartCollect,
  onStopCollect,
  onRefreshResponses,
  onAnalyzeResponse,
  onGradeUploads,
  gradingUploads,
  onCreateFileQuiz,
  onOriginalExamPublished,
}: Props) {
  const [tab, setTab] = useState<Tab>('share')
  const [dragging, setDragging] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [error, setError] = useState('')
  const [uploading, setUploading] = useState(false)
  const [expanded, setExpanded] = useState<string>('')
  const inputRef = useRef<HTMLInputElement>(null)
  const [quizFile, setQuizFile] = useState<SharedFile | null>(null)
  const [quizCount, setQuizCount] = useState('auto')
  const [quizMode, setQuizMode] = useState<QuizSourceMode>('generate')
  const [quizType, setQuizType] = useState<QuizRequestedType>('random')
  const [quizDirection, setQuizDirection] = useState('')
  const [quizSeconds, setQuizSeconds] = useState<number | null>(null)
  const [exam, setExam] = useState<OriginalExamPreview | null>(null)
  const [examAnswerFile, setExamAnswerFile] = useState<File | null>(null)
  const [examBusy, setExamBusy] = useState(false)
  const [examError, setExamError] = useState('')
  const [examWarning, setExamWarning] = useState(false)
  const [visualReviewed, setVisualReviewed] = useState(false)
  const [collectOnly, setCollectOnly] = useState(false)

  const [collectionTargets, setCollectionTargets] = useState<string[]>()
  const [quizTargets, setQuizTargets] = useState<string[]>()
  const originalPdf = quizMode === 'exam' && (quizFile?.mime_type === 'application/pdf' || /\.pdf$/i.test(quizFile?.name || ''))

  useEffect(() => { if (tab !== 'collect' || collectQuestion?.status === 'active') setCollectionTargets(undefined) }, [tab, collectQuestion?.status])
  useEffect(() => { if (!quizFile) setQuizTargets(undefined) }, [quizFile])

  async function handleOriginalExam(fileId: string) {
    if (examBusy) return
    setExamBusy(true)
    setExamError('')
    try {
      const sessionId = groupRoster.sessionId
      const token = getPresenterToken(sessionId)
      if (!token) throw new Error('找不到教師權限，請重新加入場次。')
      if (!exam) {
        const preview = await previewOriginalExam(sessionId, token, fileId, examAnswerFile)
        setExam(preview)
        setVisualReviewed(false)
        setExamWarning(preview.incompleteSuggestions)
        setCollectOnly(preview.draft.items.some(originalExamNeedsAnswer))
        if (quizSeconds === null) setQuizSeconds(preview.answerSeconds)
        return
      }
      const result = await publishOriginalExam(sessionId, token, exam, quizSeconds, quizTargets, collectOnly)
      if (!result?.question) throw new Error('原卷派送失敗。')
      setQuizFile(null)
      setExam(null)
      onOriginalExamPublished(result.question)
    } catch (caught) {
      setExamError(caught instanceof Error ? caught.message : '原卷處理失敗。')
    } finally { setExamBusy(false) }
  }

  const collecting = collectQuestion?.status === 'active'

  useEffect(() => {
    if (tab !== 'collect' || !collectQuestion) return
    void onRefreshResponses()
  }, [collectQuestion, onRefreshResponses, tab])

  const handleFiles = useCallback(async (files: File[]) => {
    if (!files.length) return
    setUploading(true)
    setError('')
    try {
      await onShareFiles(files)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '檔案上傳失敗。')
    } finally {
      setUploading(false)
    }
  }, [onShareFiles])

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    void handleFiles(Array.from(event.dataTransfer.files))
  }

  async function guard(run: () => Promise<void>) {
    setError('')
    try {
      await run()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '操作失敗。')
    }
  }

  return (
    <div className="modal-backdrop" role="presentation">
      <section aria-labelledby="file-transfer-title" aria-modal="true" className="modal file-transfer-modal" role="dialog">
        <div className="modal-heading">
          <div>
            <p className="eyebrow">InterAct</p>
            <h2 id="file-transfer-title">檔案傳送</h2>
          </div>
          <button aria-label="關閉檔案傳送" className="icon-button ghost-button" type="button" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <div className="file-transfer-tabs">
          <button className={tab === 'share' ? 'is-active' : ''} type="button" onClick={() => setTab('share')}>
            <FolderUp size={16} />教師檔案分享
          </button>
          <button className={tab === 'collect' ? 'is-active' : ''} type="button" onClick={() => setTab('collect')}>
            <FileUp size={16} />學生檔案上傳
          </button>
        </div>

        {error && <p className="error">{error}</p>}

        {tab === 'share' ? (
          <div className="file-transfer-body">
            <p className="muted">勾選「可下載」後，學生端才會顯示下載連結。</p>
            <div
              className={`file-dropzone${dragging ? ' is-dragging' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onDragLeave={() => setDragging(false)}
              onDragOver={(event) => { event.preventDefault(); setDragging(true) }}
              onDrop={onDrop}
              onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') inputRef.current?.click() }}
            >
              {uploading ? <LoaderCircle className="spin" size={26} /> : <Upload size={26} />}
              <strong>{uploading ? '上傳中...' : '拖曳檔案到這裡'}</strong>
              <span className="muted">或點選這個區塊從檔案總管選擇，可一次選多個</span>
            </div>
            <input
              hidden
              multiple
              ref={inputRef}
              type="file"
              onChange={(event) => {
                void handleFiles(Array.from(event.target.files || []))
                event.target.value = ''
              }}
            />

            <h3>分享檔案列表 <span>{sharedFiles.length}</span></h3>
            {sharedFiles.length ? (
              <ul className="file-list">
                {sharedFiles.map((file) => (
                  <li key={file.id}>
                    <div className="file-list-meta">
                      <label className="file-download-option">
                        <input type="checkbox" checked={file.downloadable === true} disabled={busy}
                          onChange={event => {
                            const downloadable = event.target.checked
                            void guard(() => onSetSharedFileDownload(file.id, downloadable))
                          }} />
                        <span>可下載</span>
                      </label>
                      <strong>{file.name}</strong>
                      <span className="muted">{formatSize(file.file_size)}</span>
                    </div>
                    <div className="file-list-actions">
                      {file.file_url && (
                        <a className="ghost-button" href={downloadHref(file.file_url, file.name)} rel="noreferrer" target="_blank">
                          <Download size={15} />開啟
                        </a>
                      )}
                      <button
                        className="danger-ghost-button"
                        disabled={busy}
                        type="button"
                        onClick={() => void guard(() => onDeleteSharedFile(file.id))}
                      >
                        <Trash2 size={15} />移除
                      </button>
                      {/* Only for formats Gemini can actually read: offering it on a
                          .pptx would fail after the question was already dispatched. */}
                      {isAnalyzableFile(file.mime_type, file.name) && (
                        <button
                          className="ghost-button"
                          disabled={busy}
                          type="button"
                          onClick={() => { setQuizFile(file); setQuizMode('generate'); setQuizCount('auto'); setQuizType('random'); setQuizDirection(''); setQuizSeconds(null); setExam(null); setExamAnswerFile(null); setExamError(''); setExamWarning(false) }}
                        >
                          <Sparkles size={15} />自訂測驗
                        </button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            ) : <p className="muted">還沒有分享任何檔案。</p>}
          </div>
        ) : (
          <div className="file-transfer-body">
            <p className="muted">派送後學生端會出現上傳按鈕，可傳文件與圖片，手機、平板還能直接拍照。收到後可逐份或一鍵批改。</p>
            <label>
              題目（選填）
              <textarea
                disabled={collecting}
                placeholder="例如：請上傳你這週的專題進度截圖"
                rows={2}
                value={collecting ? collectQuestion?.prompt_text || '' : prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>
            {!collecting && <GroupDispatchPicker roster={groupRoster} onChange={setCollectionTargets} />}
            <div className="file-transfer-controls">
              {collecting ? (
                <button disabled={busy} type="button" onClick={() => void guard(onStopCollect)}>
                  <Square size={16} />停止收件
                </button>
              ) : (
                <button disabled={busy || collectionTargets?.length === 0} type="button" onClick={() => void guard(() => onStartCollect(prompt, collectionTargets))}>
                  <Send size={16} />派送上傳功能
                </button>
              )}
              {collectQuestion && (
                <button className="ghost-button" disabled={busy} type="button" onClick={() => void guard(onRefreshResponses)}>
                  <LoaderCircle size={16} />重新整理
                </button>
              )}
              {collectQuestion && <button type="button" disabled={gradingUploads || !!fileBusyId || !fileResponses.some(item => ['pending', 'failed'].includes(item.analysis_status))} onClick={() => void guard(() => onGradeUploads(collectQuestion.id))}>{gradingUploads ? '批改中…' : '一鍵批改'}</button>}
            </div>

            {collectQuestion && (
              <>
                <h3>學生回傳 <span>{fileResponses.length}</span></h3>
                {fileResponses.length ? (
                  <ul className="file-list">
                    {fileResponses.map((response, index) => (
                      <li key={response.id}>
                        <div className="file-response-row">
                          {isImage(response.mime_type, response.name) && response.file_url && window.interactDesktop?.openSubmissionReview ? (
                            <button className="file-response-thumb-button" type="button" aria-label="放大檢視作答" onClick={() => void window.interactDesktop?.openSubmissionReview(response.session_id, response.question_id, response.id)}>
                              <img alt="學生作答" className="file-response-thumb" src={response.file_url} />
                            </button>
                          ) : isImage(response.mime_type, response.name) && response.file_url ? (
                            <a href={response.file_url} rel="noreferrer" target="_blank">
                              <img alt={response.name} className="file-response-thumb" src={response.file_url} />
                            </a>
                          ) : <span className="file-response-thumb is-placeholder"><FileUp size={18} /></span>}
                          <div className="file-list-meta">
                            <strong>{anonymousEnabled ? '匿名作答 ' + (index + 1) : response.participant_name}</strong>
                            <span className="muted">{response.name} · {formatSize(response.file_size)}</span>
                            <span className="upload-verdict-line">
                              {response.analysis_json?.verdict && (
                                <span className={`file-verdict is-${response.analysis_json.verdict}`}>
                                  {verdictLabels[response.analysis_json.verdict] || response.analysis_json.verdict}
                                </span>
                              )}
                              {typeof response.analysis_json?.score === 'number' && (
                                <span className="upload-score">{response.analysis_json.score} 分</span>
                              )}
                              {!response.analysis_json?.verdict && (
                                <span className={`file-analysis-status is-${response.analysis_status}`}>
                                  {analysisLabels[response.analysis_status]}
                                </span>
                              )}
                            </span>
                          </div>
                          <div className="file-list-actions">
                            {response.file_url && window.interactDesktop?.openSubmissionReview && <button className="icon-button" type="button" aria-label="放大檢視檔案" onClick={() => void window.interactDesktop?.openSubmissionReview(response.session_id, response.question_id, response.id)}><Maximize2 size={16} /></button>}
                            {response.file_url && (
                              <a className="ghost-button" href={downloadHref(response.file_url, response.name)} rel="noreferrer" target="_blank">
                                <Download size={15} />下載
                              </a>
                            )}
                            {response.analysis_status !== 'unsupported' && (
                              <button
                                disabled={busy || gradingUploads || !!fileBusyId || response.analysis_status === 'analyzing'}
                                type="button"
                                onClick={() => void guard(() => onAnalyzeResponse(response.id))}
                              >
                                <Sparkles size={15} />{response.analysis_status === 'success' ? '重批' : 'AI 批改'}
                              </button>
                            )}
                            {response.analysis_status === 'success' && (
                              <button
                                className="ghost-button"
                                type="button"
                                onClick={() => setExpanded(expanded === response.id ? '' : response.id)}
                              >
                                {expanded === response.id ? '收合' : '看批改'}
                              </button>
                            )}
                          </div>
                        </div>
                        {response.error_message && response.analysis_status !== 'success' && (
                          <p className="muted file-analysis-error">{response.error_message}</p>
                        )}
                        {expanded === response.id && response.analysis_json && (
                          <div className="file-analysis-detail">
                            <p>{response.analysis_json.summary_zh_tw}</p>
                            {response.analysis_json.strengths_zh_tw.length > 0 && (
                              <>
                                <h4>做得好</h4>
                                <ul>{response.analysis_json.strengths_zh_tw.map((item, index) => <li key={index}>{item}</li>)}</ul>
                              </>
                            )}
                            {response.analysis_json.improvements_zh_tw.length > 0 && (
                              <>
                                <h4>可改進</h4>
                                <ul>{response.analysis_json.improvements_zh_tw.map((item, index) => <li key={index}>{item}</li>)}</ul>
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : <p className="muted">還沒有學生上傳檔案。</p>}
              </>
            )}
          </div>
        )}
      </section>

      {quizFile && createPortal(
        <div className="modal-backdrop is-nested" role="presentation">
          <form
            aria-labelledby="file-quiz-title"
            aria-modal="true"
            className="modal question-editor-modal"
            role="dialog"
            onSubmit={(event) => {
              event.preventDefault()
              const direction = quizDirection.trim()
              if ((quizMode === 'generate' && !direction) || quizTargets?.length === 0) return
              const file = quizFile
              if (originalPdf) { void handleOriginalExam(file.id); return }
              setQuizFile(null)
              void guard(() => onCreateFileQuiz(file.id, { ...quizSettingsFrom(quizMode === 'generate' ? quizCount : 'auto', quizMode === 'generate' ? quizType : 'random', direction), sourceMode: quizMode, answerSeconds: quizSeconds }, quizTargets))
            }}
          >
            <h2 id="file-quiz-title">自訂測驗</h2>
            <p className="muted">以「{quizFile.name}」為教材出題，派送後學生端會立刻看到題目。</p>
            <GroupDispatchPicker roster={groupRoster} onChange={setQuizTargets} />
            <label>
              派送方式
              <select value={quizMode} disabled={examBusy} onChange={event => { setQuizMode(event.target.value as QuizSourceMode); setExam(null); setExamError('') }}>
                <option value="generate">依教材產生測驗</option>
                <option value="exam">照原卷出題</option>
                <option value="survey">不計分問卷或課後回饋</option>
              </select>
            </label>
            {quizMode === 'generate' ? <CustomQuizFields
              count={quizCount}
              direction={quizDirection}
              quizType={quizType}
              onCountChange={setQuizCount}
              onDirectionChange={setQuizDirection}
              onTypeChange={setQuizType}
            /> : quizMode === 'survey' ? (
              <label>
                出題方向（選填）
                <textarea value={quizDirection} onChange={event => setQuizDirection(event.target.value)} maxLength={2000} />
              </label>
            ) : originalPdf ? <>
              <p className="muted">使用 PDF 原文與原題順序。請先預覽，確認答案、配分及電寫題型後再派送。</p>
              {!exam && <label>另附答案 PDF（選填）
                <input type="file" accept="application/pdf,.pdf" disabled={examBusy} onChange={event => setExamAnswerFile(event.target.files?.[0] || null)} />
                {examAnswerFile && <small>{examAnswerFile.name}</small>}
              </label>}
            </> : null}
            {examError && <p className="error" role="alert">{examError}</p>}
            {exam && quizMode === 'exam' && <div className="original-exam-preview">
              <label>測驗名稱
                <input value={exam.draft.title} required maxLength={200} onChange={event => {
                  const title = event.target.value
                  setExam(current => current && { ...current, draft: { ...current.draft, title } })
                }} />
              </label>
              {examWarning && <p className="muted">部分題型或答案未能取得 AI 建議，請在下方核對。</p>}
              {exam.visualBackendPending && <p className="muted">目前可預覽和補框。派送雙欄數學卷需要新版課堂後端與學生端。</p>}
              {!!exam.excludedPages.length && <p>已遮蔽或排除答案頁 {exam.excludedPages.join('、')}</p>}
              <details><summary>查看學生可見的原卷頁面</summary>
                {exam.layout.pages.map(page => <img key={page.number} src={page.image} alt={`原卷第 ${page.number} 頁`} loading="lazy" />)}
              </details>
              {exam.visualBlocks && <VisualOriginalExamEditor blocks={exam.visualBlocks} pages={exam.layout.pages} onChange={visualBlocks => {
                const { items, placements } = flattenVisualExam(visualBlocks)
                setVisualReviewed(false)
                setExam(current => current && ({ ...current, visualBlocks,
                  draft: { ...current.draft, items }, layout: { ...current.layout, items: placements } }))
              }} />}
              {exam.visualBlocks && <label className="multi-select-setting">
                <input type="checkbox" checked={visualReviewed} onChange={event => setVisualReviewed(event.target.checked)} />
                已核對原卷範圍、各格作答方式與配分
              </label>}
              {!exam.visualBlocks && exam.draft.items.map((item, index) => {
                const position = exam.layout.items[index]
                const updateItem = (change: Partial<typeof item>) => setExam(current => current && ({
                  ...current, draft: { ...current.draft, items: current.draft.items.map((entry, at) => at === index ? { ...entry, ...change } : entry) },
                }))
                return <fieldset key={position.number}>
                  <legend>第 {position.number} 題</legend>
                  <p>{item.prompt_text}</p>
                  {item.options.length > 0 && <p>{item.options.join('　')}</p>}
                  <label>配分<input type="number" min=".01" step=".01" value={item.points}
                    onChange={event => updateItem({ points: Number(event.target.value) })} /></label>
                  {['short_answer', 'fill_blank'].includes(item.type) && <label>作答方式
                    <select value={position.handwriting ? 'handwriting' : 'text'} onChange={event => {
                      const handwriting = event.target.value === 'handwriting'
                      setExam(current => current && ({ ...current, layout: { ...current.layout,
                        items: current.layout.items.map((entry, at) => at === index ? { ...entry, handwriting } : entry) } }))
                    }}><option value="text">文字輸入</option><option value="handwriting">電寫或拍照</option></select>
                  </label>}
                  <label>參考答案（每行一個，配對及排序依答案順序）<textarea value={item.accepted_answers.join('\n')}
                    onChange={event => updateItem({ accepted_answers: event.target.value.split('\n') })} /></label>
                  {['short_answer', 'fill_blank'].includes(item.type) && <label>評分準則<textarea value={item.rubric}
                    onChange={event => updateItem({ rubric: event.target.value })} /></label>}
                </fieldset>
              })}
              <label className="multi-select-setting"><input type="checkbox" checked={collectOnly} onChange={event => setCollectOnly(event.target.checked)} />只收卷，暫不自動評分</label>
            </div>}
            {originalPdf ? <label>作答時間（分鐘，留空不限時）
              <input type="number" min="1" max="180" value={quizSeconds == null ? '' : quizSeconds / 60}
                onChange={event => setQuizSeconds(event.target.value === '' ? null : Number(event.target.value) * 60)} />
            </label> : <TimingRow label="作答時間" offLabel="不限時" presets={ANSWER_PRESETS} value={quizSeconds} onChange={setQuizSeconds} />}
            <div className="modal-actions">
              <button className="ghost-button" disabled={examBusy} type="button" onClick={() => setQuizFile(null)}>
                <X size={17} />取消
              </button>
              <button disabled={busy || examBusy || (quizMode === 'generate' && !quizDirection.trim()) || quizTargets?.length === 0
                || Boolean(exam?.visualBlocks && (!visualReviewed || !exam.draft.items.length))} type="submit">
                <Sparkles size={17} />{originalPdf ? examBusy ? '處理原卷中…' : exam ? '確認並派送原卷' : '預覽原卷' : 'AI 出題並派送'}
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}
    </div>
  )
}
