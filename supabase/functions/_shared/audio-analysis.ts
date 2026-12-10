import { getAdminClient } from './supabase.ts'
import { geminiThinkingConfig, requestGemini } from './ai.ts'

const audioAnalysisCoreSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['pronunciation', 'oral_response'] },
    detected_language: { type: 'string' },
    transcript: { type: 'string' },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    summary: { type: 'string' },
    relevance: { type: 'string' },
    clarity: { type: 'string' },
    completeness: { type: 'string' },
    strengths: { type: 'array', items: { type: 'string' } },
    improvements: { type: 'array', items: { type: 'string' } },
    limitations: { type: 'array', items: { type: 'string' } },
  },
  required: [
    'mode', 'detected_language', 'transcript', 'score', 'summary', 'relevance',
    'clarity', 'completeness', 'strengths', 'improvements', 'limitations',
  ],
}

const estimatedScoreSchema = { type: ['integer', 'null'], minimum: 0, maximum: 100 }
const pronunciationProperties = {
  reference_text: { type: ['string', 'null'] },
  accuracy: estimatedScoreSchema,
  fluency: estimatedScoreSchema,
  prosody: estimatedScoreSchema,
  observations: {
    type: 'array',
    maxItems: 6,
    items: {
      type: 'object',
      additionalProperties: false,
      properties: {
        excerpt: { type: 'string' },
        observation: { type: 'string' },
        practice: { type: 'string' },
      },
      required: ['excerpt', 'observation', 'practice'],
    },
  },
}

function audioAnalysisSchema(isPronunciation: boolean) {
  const core = isPronunciation ? {
    ...audioAnalysisCoreSchema,
    properties: {
      ...audioAnalysisCoreSchema.properties,
      pronunciation: {
        type: 'object',
        additionalProperties: false,
        properties: pronunciationProperties,
        required: Object.keys(pronunciationProperties),
      },
    },
    required: [...audioAnalysisCoreSchema.required, 'pronunciation'],
  } : audioAnalysisCoreSchema

  return {
    ...core,
    properties: {
      ...core.properties,
      translations: {
        type: 'object',
        additionalProperties: false,
        properties: { en: core },
        required: ['en'],
      },
    },
    required: [...core.required, 'translations'],
  }
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return btoa(binary)
}

function extractText(data: Record<string, unknown>) {
  const candidates = Array.isArray(data.candidates) ? data.candidates : []
  const candidate = candidates[0] as { content?: { parts?: Array<{ text?: string }> } } | undefined
  return candidate?.content?.parts?.map((part) => part.text || '').join('') || ''
}

export async function analyzeAudioResponse(input: {
  mode: 'pronunciation' | 'oral_response'
  promptText: string | null
  screenshotUrl: string
  audioBytes: Uint8Array
  audioMimeType: string
}) {
  const imageResponse = await fetch(input.screenshotUrl)
  if (!imageResponse.ok) throw new Error(`Could not download screenshot (${imageResponse.status}).`)
  const imageBytes = new Uint8Array(await imageResponse.arrayBuffer())
  const imageMimeType = imageResponse.headers.get('content-type') || 'image/png'

  const isPronunciation = input.mode === 'pronunciation'
  const modeInstruction = isPronunciation
    ? [
      '這是朗讀發音練習。優先使用講者填寫的指定朗讀內容，空白時才擷取截圖中明確的朗讀文字。reference_text 只可引用題目提供的原文，排除題目指示，不翻譯；無法確認時填 null，不可用錄音逐字稿代替原文。',
      '從錄音評估 pronunciation.accuracy（讀音準確度）、fluency（語速、停頓及連貫性）、prosody（聲調、重音或語調，依朗讀語言而定）。各項均為 0 到 100 的教學用估計，無法從錄音可靠判讀的項目填 null，並在 limitations 說明。可接受的區域口音和自然變調不扣分。',
      'observations 只列最多六個能定位且能練習的例子，依錄音順序。excerpt 引用原文中對應的字詞；原文無法取得時可引用實際聽到的片段。observation 明確區別聲母、韻母、聲調（華語）或音素、重音（依語言）的可辨識問題，以及停頓、漏讀、加讀等，practice 提供該片段的練法。只有逐字稿有差異時，不可把它當成發音錯誤；聽不清楚時不猜測，也不自行補足例子。',
      'relevance 說明與原文的一致性，completeness 說明是否讀完。無法確認原文時要說明無法核對漏讀或加讀。英文版保留原文、片段、分數、列數與順序，只翻譯說明和練法。',
    ].join(' ')
    : '這是口語回應評測。先從題目文字與截圖判讀問題，再自動辨識錄音語言，評估回答與問題的關聯性、表達清楚度與內容完整度；不要把口音本身視為錯誤。'

  const response = await requestGemini(JSON.stringify({
      systemInstruction: {
        parts: [{
          text: `你是 InterAct 的口語學習評測助理。請先使用繁體中文提供具體、尊重且可行的個別回饋，再於 translations.en 提供結構相同且忠實的英文翻譯；英文版不可另行評分或推論。${modeInstruction} transcript 必須忠實轉寫學員實際說出的內容。score 為 0 到 100 的整體表現分數。若音質不足、語音太短或無法辨識，請保守評分並在 limitations 說明，不可捏造內容。`,
        }],
      },
      contents: [{
        role: 'user',
        parts: [
          { text: JSON.stringify({ mode: input.mode, presenter_question: input.promptText }) },
          { inlineData: { mimeType: imageMimeType, data: bytesToBase64(imageBytes) } },
          { inlineData: { mimeType: input.audioMimeType, data: bytesToBase64(input.audioBytes) } },
        ],
      }],
      generationConfig: {
        thinkingConfig: geminiThinkingConfig('realtime'),
        responseFormat: { text: { mimeType: 'APPLICATION_JSON', schema: audioAnalysisSchema(isPronunciation) } },
      },
    }), 'realtime', { primaryTimeoutMs: 25_000, fallbackTimeoutMs: 25_000 })
  const output = extractText(await response.json())
  if (!output) throw new Error('Gemini returned no audio analysis.')
  return JSON.parse(output)
}

export async function removeRecording(storagePath: string) {
  await getAdminClient().storage.from('interact-recordings').remove([storagePath])
}
