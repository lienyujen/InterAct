import type { SessionEvent } from './index'

export {}

declare global {
  interface InterActCaptureSource {
    displayBounds?: { x: number; y: number; width: number; height: number }
    id: string
    displayId: string | null
    name: string
    width: number
    height: number
    thumbnailDataUrl: string
    appIconDataUrl: string | null
  }

  interface InterActDesktopRelease { version: string; size: number; assetName: string }

  interface Window {
    interactDesktop?: {
      isDesktop: boolean
      platform: string
      updateInfo?: { version: string; supported: boolean }
      checkForUpdate?: () => Promise<InterActDesktopRelease | null>
      installUpdate?: (version: string) => Promise<{ opened: boolean }>
      readBackendRevision?: (ref: string, key: string) => Promise<number>
      getPortableBackendConfig?: () =>
        | { ok: true; path: string; hasFile: boolean; source: 'json' | 'env' | null; config: { ref: string; key: string; appUrl?: string } | null }
        | { ok: false; path: string; hasFile: true; message: string }
      savePortableBackendConfig?: (config: { ref: string; key: string; appUrl?: string }) => { ok: true } | { ok: false; message: string }
      enterPresenterMode: (sessionId: string) => Promise<void>
      setPresenterExpanded: (expanded: boolean, settingsOpen?: boolean, interactiveOpen?: boolean) => Promise<void>
      setLotteryInteraction: (enabled: boolean) => Promise<void>
      showLottery: (event: SessionEvent) => Promise<void>
      getLatestLottery: () => Promise<SessionEvent | null>
      onLottery: (callback: (event: SessionEvent) => void) => () => void
      openSessionReport: (sessionId: string, generate?: boolean) => Promise<void>
      returnFromSessionReport: () => Promise<boolean>
      openWordCloud: (sessionId: string) => Promise<void>
      openRoster: (sessionId: string) => Promise<void>
      openCustomQuizReview: (sessionId: string, questionId: string) => Promise<void>
      openHotspotReview: (sessionId: string, questionId: string) => Promise<void>
      openJoinDisplay: (joinUrl: string) => Promise<void>
      openBoardReview: (sessionId: string, questionId: string) => Promise<void>
      openSubmissionReview: (sessionId: string, questionId: string, responseId?: string) => Promise<void>
      openOrderingReview: (sessionId: string, questionId: string) => Promise<void>
      openCameraPoll: (sessionId: string) => Promise<void>
      minimize: () => Promise<void>
      close: () => Promise<void>
      listCaptureSources: () => Promise<InterActCaptureSource[]>
      startCaptureSelection: () => Promise<InterActCaptureSource>
      selectionContentBounds?: () => Promise<{ x: number; y: number; width: number; height: number }>
      finishCaptureSelection: (expanded?: boolean) => Promise<void>
      logDiagnostic: (details: Record<string, string | number | boolean | null | undefined>) => Promise<void>
      supabaseManagement?: (request: {
        path: string
        method?: string
        token: string
        json?: unknown
        files?: Array<{ name: string; contents: string }>
        metadata?: unknown
      }) => Promise<{ ok: boolean; status: number; body: string }>
    }
  }
}
