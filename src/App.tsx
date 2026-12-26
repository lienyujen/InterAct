import { HashRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import { DesktopWindowChrome } from './components/DesktopWindowChrome'
import { ErrorBoundary } from './ErrorBoundary'
import { DesktopOverlayPage } from './routes/DesktopOverlayPage'
import { CustomQuizReviewPage } from './routes/CustomQuizReviewPage'
import { HotspotReviewPage } from './routes/HotspotReviewPage'
import { HomePage } from './routes/HomePage'
import { JoinPage } from './routes/JoinPage'
import { JoinDisplayPage } from './routes/JoinDisplayPage'
import { ParticipantPage } from './routes/ParticipantPage'
import { RosterPage } from './routes/RosterPage'
import { PresenterNewPage } from './routes/PresenterNewPage'
import { PresenterPage } from './routes/PresenterPage'
import { CameraPollPage } from './routes/CameraPollPage'
import { SessionReportPage } from './routes/SessionReportPage'
import { BoardReviewPage } from './routes/BoardReviewPage'
import { SubmissionReviewPage } from './routes/SubmissionReviewPage'
import { OrderingReviewPage } from './routes/OrderingReviewPage'
import { WindowErrorBoundary } from './components/WindowErrorBoundary'
import { WordCloudPage } from './routes/WordCloudPage'
import { BackendSetup } from './components/BackendSetup'
import { isSupabaseConfigured } from './lib/supabase'
import { useSessionReportBack } from './lib/sessionReportNavigation'

function AppRoutes() {
  const location = useLocation()
  const returnFromSessionReport = useSessionReportBack()
  const isDesktop = Boolean(window.interactDesktop)
  const isJoinDisplay = isDesktop && location.pathname === '/join-display'
  const isDesktopOverlay = location.pathname.startsWith('/desktop-overlay/')
  const isCustomQuizReview = location.pathname.startsWith('/custom-quiz-review/')
  const isHotspotReview = location.pathname.startsWith('/hotspot-review/')
  const isBoardReview = location.pathname.startsWith('/board-review/')
  const isSubmissionReview = location.pathname.startsWith('/submission-review/')
  const isOrderingReview = location.pathname.startsWith('/ordering-review/')
  const isDesktopPresenter = isDesktop && location.pathname.startsWith('/presenter/') && location.pathname !== '/presenter/new'
  const isCameraPoll = location.pathname.startsWith('/camera-poll/')
  const isSessionReport = location.pathname.startsWith('/session-report/')
  const isWordCloud = location.pathname.startsWith('/word-cloud/')
  const isRoster = location.pathname.startsWith('/roster/')

  // A downloaded build has no project baked in, so ask the presenter for theirs
  // before anything else. Students arrive through a link that already carries one.
  if (isDesktop && !isSupabaseConfigured && !isJoinDisplay) {
    return (
      <div className="desktop-shell">
        <DesktopWindowChrome confirmClose={false} />
        <BackendSetup />
      </div>
    )
  }

  return (
    <div className={isDesktop ? 'desktop-shell' : undefined}>
      {!isJoinDisplay && !isDesktopOverlay && !isDesktopPresenter && !isCustomQuizReview && !isHotspotReview && !isBoardReview && !isSubmissionReview && !isOrderingReview && !isRoster && !isCameraPoll && (
        <DesktopWindowChrome
          confirmClose={!isWordCloud}
          onBack={isSessionReport ? returnFromSessionReport : undefined}
        />
      )}
      <Routes>
        <Route path="/camera-poll/:sessionId" element={isDesktop ? <WindowErrorBoundary><CameraPollPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/" element={<HomePage />} />
        <Route path="/presenter/new" element={isDesktop ? <PresenterNewPage /> : <Navigate to="/" replace />} />
        <Route path="/presenter/:sessionId" element={isDesktop ? <PresenterPage /> : <Navigate to="/" replace />} />
        <Route path="/desktop-overlay/:sessionId" element={isDesktop ? <DesktopOverlayPage /> : <Navigate to="/" replace />} />
        <Route path="/custom-quiz-review/:sessionId/:questionId" element={isDesktop ? <WindowErrorBoundary><CustomQuizReviewPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/hotspot-review/:sessionId/:questionId" element={isDesktop ? <WindowErrorBoundary><HotspotReviewPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/board-review/:sessionId/:questionId" element={isDesktop ? <WindowErrorBoundary><BoardReviewPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/submission-review/:sessionId/:questionId" element={isDesktop ? <WindowErrorBoundary><SubmissionReviewPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/ordering-review/:sessionId/:questionId" element={isDesktop ? <WindowErrorBoundary><OrderingReviewPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/session-report/:sessionId" element={isDesktop ? <SessionReportPage /> : <Navigate to="/" replace />} />
        <Route path="/roster/:sessionId" element={isDesktop ? <RosterPage /> : <Navigate to="/" replace />} />
        <Route path="/word-cloud/:sessionId" element={isDesktop ? <WordCloudPage /> : <Navigate to="/" replace />} />
        <Route path="/join/:sessionId" element={<JoinPage />} />
        <Route path="/join-display" element={isDesktop ? <WindowErrorBoundary><JoinDisplayPage /></WindowErrorBoundary> : <Navigate to="/" replace />} />
        <Route path="/participant/:sessionId" element={<ParticipantPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </div>
  )
}

export function App() {
  return (
    <HashRouter>
      <ErrorBoundary>
        <AppRoutes />
      </ErrorBoundary>
    </HashRouter>
  )
}

export default App
