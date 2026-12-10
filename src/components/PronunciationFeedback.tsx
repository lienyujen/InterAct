import type { ParticipantLocale } from '../lib/participantI18n'
import type { AudioAnalysis } from '../types'

export function PronunciationFeedback({ analysis, locale = 'zh-TW' }: {
  analysis: AudioAnalysis | null | undefined
  locale?: ParticipantLocale
}) {
  const english = locale === 'en'
  const details = analysis?.pronunciation
  if (!analysis || !details) return null

  const translation = english ? analysis.translations?.en : undefined
  const observations = translation?.pronunciation?.observations ?? details.observations
  const limitations = translation?.limitations ?? analysis.limitations
  const scores = [
    { label: english ? 'Pronunciation accuracy' : '發音準確度', score: details.accuracy },
    { label: english ? 'Fluency' : '流暢度', score: details.fluency },
    { label: english ? 'Tone and prosody' : '聲調與韻律', score: details.prosody },
  ]

  return (
    <section className="audio-feedback-section">
      <strong>{english ? 'Pronunciation analysis (AI estimates)' : '發音分析（AI 估計）'}</strong>
      <dl className="audio-analysis-grid">
        {scores.map(({ label, score }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{score === null ? (english ? 'Could not assess' : '無法判讀') : `${score}/100`}</dd>
          </div>
        ))}
      </dl>
      {details.reference_text && (
        <details>
          <summary>{english ? 'Reference text' : '對照的朗讀原文'}</summary>
          <p>{details.reference_text}</p>
        </details>
      )}
      {observations.length > 0 && (
        <ul>
          {observations.map(({ excerpt, observation, practice }, index) => (
            <li key={index}>
              <strong>{excerpt}</strong>
              <p>{observation}</p>
              <p>{english ? 'Practice: ' : '練習方式：'}{practice}</p>
            </li>
          ))}
        </ul>
      )}
      {limitations.length > 0 && <p className="muted">{limitations.join(' · ')}</p>}
    </section>
  )
}
