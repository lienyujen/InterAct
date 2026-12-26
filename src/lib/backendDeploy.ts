// Deploys the backend straight from the app, so nobody has to install the
// Supabase CLI to get started. The request shape mirrors what the CLI sends:
// multipart/form-data with one JSON `metadata` part and a `file` part per
// source file, named by its path relative to the project root.
//
// The Management API sends no CORS headers, so every call goes through the
// Electron main process. That also means this only works in the desktop app.

import type { BackendConfig } from './supabase'
import { backendRevision, backendStatusSlug, backendUpdatePlan } from '../../supabase/functions/_shared/backend-revision'
import { testBackendConfig } from './supabase'

// Vite inlines these at build time, so the sources travel inside the app.
const functionSources = import.meta.glob('/supabase/functions/**/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

const schemaSql = Object.values(
  import.meta.glob('/supabase/schema.sql', { query: '?raw', import: 'default', eager: true }),
)[0] as string | undefined

export const deployableFunctions = [
  'create-session',
  'participant-action',
  'presenter-action',
  'analyze-question',
  'analyze-session',
  'generate-exit-ticket',
  'shorten-url',
  'openai-realtime-session',
  'gemini-caption-relay',
  backendStatusSlug,
] as const

export type DeployStep = {
  slug: string
  status: 'pending' | 'running' | 'done' | 'failed'
  message?: string
}

export const canDeployBackend = typeof window !== 'undefined' && Boolean(window.interactDesktop?.supabaseManagement)

type ManagementRequest = {
  path: string
  method?: string
  token: string
  json?: unknown
  files?: Array<{ name: string; contents: string }>
  metadata?: unknown
}

async function call(request: ManagementRequest) {
  const bridge = window.interactDesktop?.supabaseManagement
  if (!bridge) throw new Error('自動部署只能在 InterAct 桌面版使用。')
  return bridge(request)
}

function describe(body: string, fallback: string, status: number) {
  try {
    const parsed = JSON.parse(body) as { message?: unknown; error?: unknown }
    const detail = typeof parsed.message === 'string' ? parsed.message
      : typeof parsed.error === 'string' ? parsed.error
        : ''
    if (detail) return detail
  } catch {
    // Not JSON — fall through to the generic message.
  }
  return status ? `${fallback}（HTTP ${status}）` : `${fallback}：${body.slice(0, 120)}`
}

function sourcesFor(slug: string) {
  const prefix = `/supabase/functions/${slug}/`
  const own = Object.entries(functionSources).filter(([path]) => path.startsWith(prefix))
  const shared = Object.entries(functionSources).filter(([path]) => path.startsWith('/supabase/functions/_shared/'))
  return [...own, ...shared]
}

export async function deployFunction(ref: string, token: string, slug: string) {
  const files = sourcesFor(slug)
  if (!files.length) throw new Error(`找不到 ${slug} 的原始碼。`)

  const result = await call({
    path: `/v1/projects/${ref}/functions/deploy?slug=${encodeURIComponent(slug)}`,
    method: 'POST',
    token,
    metadata: {
      name: slug,
      verify_jwt: false,
      entrypoint_path: `supabase/functions/${slug}/index.ts`,
      import_map_path: '',
      static_patterns: [],
    },
    // Names are anchored at the project root, matching the CLI's own uploads.
    files: files.map(([path, contents]) => ({ name: path.replace(/^\//, ''), contents })),
  })
  if (!result.ok) throw new Error(describe(result.body, `${slug} 部署失敗`, result.status))
}

// The CLI asks for this before every query it runs. Without it the query role
// lacks the rights to write outside `public`, which is where the storage buckets
// live — the schema then appears to apply while creating no buckets at all.
async function elevate(ref: string, token: string) {
  try {
    await call({ path: `/v1/projects/${ref}/cli/login-role`, method: 'POST', token, json: {} })
  } catch {
    // Older projects may not offer it; the query below still reports any failure.
  }
}

async function query(ref: string, token: string, sql: string, whatFailed: string) {
  await elevate(ref, token)
  const result = await call({
    path: `/v1/projects/${ref}/database/query`,
    method: 'POST',
    token,
    json: { query: sql },
  })
  if (!result.ok) throw new Error(describe(result.body, whatFailed, result.status))
  // A SQL error can come back with a 200, which would otherwise look like success
  // and leave the project half-built with nothing to show for it.
  try {
    const parsed = JSON.parse(result.body) as unknown
    const payload = Array.isArray(parsed) ? parsed[0] : parsed
    const detail = (payload as { error?: unknown; message?: unknown })?.error
      ?? (payload as { message?: unknown })?.message
    if (typeof detail === 'string' && detail.trim()) throw new Error(`${whatFailed}：${detail}`)
  } catch (caught) {
    if (caught instanceof Error && caught.message.startsWith(whatFailed)) throw caught
    // A non-JSON body is what a plain successful statement returns.
  }
  return result.body
}

export async function runSchema(ref: string, token: string) {
  if (!schemaSql) throw new Error('找不到 schema.sql。')
  await query(ref, token, schemaSql, '建立資料表失敗')
}

export async function readBackendRevision(config: BackendConfig) {
  const bridge = window.interactDesktop?.readBackendRevision
  if (!bridge) throw new Error('請使用 InterAct 桌面版檢查課堂功能。')
  return bridge(config.ref, config.key)
}

export async function updateBackend(config: BackendConfig, token: string, onProgress: (completed: number, total: number) => void) {
  const revision = await readBackendRevision(config)
  if (revision >= backendRevision) return
  const plan = backendUpdatePlan(revision)
  const tasks = [
    ...(plan.schema ? [() => runSchema(config.ref, token)] : []),
    ...[...plan.functions, backendStatusSlug].map((slug) => () => deployFunction(config.ref, token, slug)),
  ]
  onProgress(0, tasks.length)
  for (const [index, task] of tasks.entries()) {
    await task()
    onProgress(index + 1, tasks.length)
  }
  // A just-deployed worker can take a moment to replace the previous revision.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await readBackendRevision(config) >= backendRevision) return
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error('更新已送出。請稍候，再檢查課堂功能是否已更新。')
}

// Confirms the project really has what the app needs. Without this a schema that
// silently did nothing would only surface later as an unexplained failure the
// first time someone tries to dispatch a screenshot.
type Counts = { tables?: number; buckets?: number; columns?: number; routines?: number; missing_grants?: string[] }

export async function verifyBackend(ref: string, token: string) {
  const body = await query(
    ref,
    token,
    `select
       array(select t.table_name::text from information_schema.tables t
          where t.table_schema = 'public' and t.table_type = 'BASE TABLE'
            and t.table_name in ('sessions','participants','presenter_session_keys',
              'participant_session_keys','participant_devices','group_award_batches','messages','screenshots','questions','answers',
              'audio_responses','shared_files','file_responses','participant_points',
              'board_posts','board_reactions','question_keys','ai_summaries','exit_tickets',
              'shared_contents','quizzes','quiz_items','quiz_item_keys','quiz_attempts',
              'quiz_item_answers','caption_segments','session_events','written_question_keys','written_answer_grades',
              'hotspot_pins','hotspot_scorecards')
            and (not has_schema_privilege('service_role', 'public', 'USAGE')
              or exists (select 1 from unnest(array['SELECT','INSERT','UPDATE','DELETE']) p
                where not has_table_privilege('service_role', format('public.%I', t.table_name), p)))) as missing_grants,
       (select count(*) from information_schema.tables
          where table_schema = 'public' and table_name in ('sessions','questions','participants','shared_files','board_posts','board_reactions','participant_devices','group_award_batches')) as tables,
       (select count(*) from storage.buckets
          where id in ('interact-screenshots','interact-recordings','interact-files','interact-teacher-files')) as buckets,
       (select count(*) from information_schema.columns
          where table_schema = 'public'
            and (table_name, column_name) in (
              ('questions','translations'),
              ('questions','allow_multiple'),
              ('sessions','exit_ticket_prompt_en'),
              ('sessions','interpretation_languages'),
              ('sessions','caption_position'),
              ('sessions','board_question_id'),
              ('questions','board_formats'),
              ('questions','target_participant_ids'),
              ('sessions','classroom_groups'),
              ('sessions','classroom_group_revision'),
              ('shared_files','downloadable'),
              ('participants','device_count'),
              ('quizzes','graded')
            )) as columns,
       -- The insert policy on board_posts calls these. If the policy was
       -- created but the functions were not, every card a student tries to
       -- put up is refused, and the only clue is a row-level-security error
       -- in front of a class.
       (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname in ('board_card_count','board_parent_exists')) as routines`,
    '檢查部署結果失敗',
  )

  const first = (() => {
    try {
      const parsed = JSON.parse(body) as unknown
      if (Array.isArray(parsed)) return parsed[0] as Counts
      const wrapped = parsed as { rows?: unknown[]; result?: unknown[]; data?: unknown[] }
      const rows = wrapped.rows || wrapped.result || wrapped.data
      return rows?.[0] as Counts | undefined
    } catch {
      return undefined
    }
  })()

  if (!first) throw new Error('無法讀取部署結果，請到 Supabase 後台確認資料表與 Storage 是否建立。')
  if (!Array.isArray(first.missing_grants)) throw new Error('無法確認資料庫的後端存取權限，請重新執行自動部署。')
  if (first.missing_grants.length) {
    throw new Error(`資料庫缺少後端存取權限（${first.missing_grants.join('、')}），請重新執行自動部署以補齊；不需要刪除專案或既有場次。`)
  }
  if (Number(first.tables) < 8) throw new Error(`資料表未建立完整（找到 ${first.tables ?? 0}/8），請重新執行部署。`)
  if (Number(first.routines) < 2) {
    throw new Error(`討論板的資料庫函式未建立（找到 ${first.routines ?? 0}/2），學生會無法貼文。請重新執行部署。`)
  }
  if (Number(first.columns) < 13) {
    throw new Error(`資料表缺少必要欄位（找到 ${first.columns ?? 0}/13）。這通常表示專案是用舊版建立的 —— 再按一次自動部署即可補齊。`)
  }
  if (Number(first.buckets) < 4) {
    throw new Error(`Storage bucket 未建立完整（找到 ${first.buckets ?? 0}/4）。請重新執行部署，確認教師原始檔的 interact-teacher-files 為非公開。`)
  }
}

// The check above proves the tables are there. It does not prove the class can
// read them, because it asks through the Management API, which answers with the
// project's own authority and sees everything regardless of who has been
// granted what. The publishable key is the only key a student's browser ever
// holds, so it is the one that has to be able to read a row — and PostgREST
// answers a table the key cannot see with a 404, which the setup screen then
// reported as "run schema.sql", sending people off to do by hand what had just
// been done for them. Asking with the real key turns that into a sentence here,
// where the deployment is still on screen.
export async function verifyPublicAccess(ref: string, key: string) {
  if (!key) {
    throw new Error('請先在上面填入 publishable key —— 部署完要用它確認學生端讀得到資料。')
  }
  const result = await testBackendConfig(ref, key)
  if (!result.ok) {
    throw new Error(`資料表建好了，但用 publishable key 讀不到：${result.message}`)
  }
}

// Replacing this secret is how a machine loses access: the old value stops
// being accepted the moment the new one lands, so a laptop left behind in a
// classroom cannot keep starting classes on the teacher's account.
export async function setOwnerKey(ref: string, token: string, ownerKey: string) {
  const result = await call({
    path: `/v1/projects/${ref}/secrets`,
    method: 'POST',
    token,
    json: [{ name: 'INTERACT_OWNER_KEY', value: ownerKey }],
  })
  if (!result.ok) throw new Error(describe(result.body, '設定管理金鑰失敗', result.status))
}

export async function setSecrets(ref: string, token: string, secrets: Record<string, string>) {
  const entries = Object.entries(secrets)
    .map(([name, value]) => ({ name, value: value.trim() }))
    .filter((entry) => entry.value)
  if (!entries.length) return

  const result = await call({
    path: `/v1/projects/${ref}/secrets`,
    method: 'POST',
    token,
    json: entries,
  })
  if (!result.ok) throw new Error(describe(result.body, '設定金鑰失敗', result.status))
}

// Fails fast on a token that cannot do the job, rather than part way through.
export async function checkToken(ref: string, token: string) {
  const result = await call({ path: `/v1/projects/${ref}/functions`, token })
  if (result.ok) return { ok: true as const }
  if (result.status === 401) return { ok: false as const, message: '權杖無效或已過期。' }
  if (result.status === 403) {
    return { ok: false as const, message: '權杖權限不足，請確認已勾選 Edge Functions 的寫入權限。' }
  }
  if (result.status === 404) return { ok: false as const, message: '找不到這個專案，請確認專案識別碼。' }
  if (result.status === 0) return { ok: false as const, message: `無法連線到 Supabase：${result.body.slice(0, 100)}` }
  return { ok: false as const, message: describe(result.body, '權杖檢查失敗', result.status) }
}
