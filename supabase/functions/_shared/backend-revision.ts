// Add a revision when an installed project needs changing. List the functions
// affected by shared helpers too, so a project can skip desktop-only releases.
export const backendRevisions = [
  { revision: 1, functions: ['presenter-action', 'participant-action', 'analyze-question', 'analyze-session', 'create-session', 'generate-exit-ticket', 'shorten-url', 'openai-realtime-session', 'gemini-caption-relay'], schema: true, features: ['作答批改', '圖上點選', '自訂測驗計時'] },
  { revision: 2, functions: ['presenter-action', 'participant-action', 'analyze-session'], schema: true, features: ['分組加分', '同名裝置合併', '檔案下載與問卷'] },
  { revision: 3, functions: ['presenter-action', 'participant-action', 'analyze-session'], schema: true, features: ['PDF 問卷、矩陣題與選填題'] },
  { revision: 4, functions: ['presenter-action'], schema: false, features: ['圖上點選加分更新', '錄音評分權重', '選擇題與投票截圖設定'] },
  { revision: 5, functions: ['presenter-action', 'participant-action'], schema: true, features: ['圖釘鎖定與釋放', '問卷其他選項填寫'] },
  { revision: 6, functions: ['presenter-action'], schema: false, features: ['完整載入問卷填答與自訂測驗成績'] },
  { revision: 7, functions: ['presenter-action', 'participant-action'], schema: true, features: ['原卷預覽、題組及電寫作答'] },
  { revision: 8, functions: ['presenter-action', 'participant-action'], schema: false, features: ['雙欄數學原卷、逐格計分和選填算式'] },
  { revision: 9, functions: ['presenter-action', 'participant-action'], schema: false, features: ['沒有解答的原卷自動備答及評分'] },
]

export const backendStatusSlug = 'backend-update-status'
export const backendRevision = backendRevisions.at(-1)?.revision ?? 0

export function backendUpdatePlan(installed: number) {
  const pending = backendRevisions.filter((entry) => entry.revision > installed)
  return {
    functions: [...new Set(pending.flatMap((entry) => entry.functions))],
    schema: pending.some((entry) => entry.schema),
    features: [...new Set(pending.flatMap((entry) => entry.features))],
  }
}
