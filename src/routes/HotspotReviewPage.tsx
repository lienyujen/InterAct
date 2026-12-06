import { useParams } from 'react-router-dom'
import { HotspotReview } from '../components/HotspotReview'

export function HotspotReviewPage() {
  const { sessionId = '', questionId = '' } = useParams()
  return (
    <main className="hotspot-review-window">
      <HotspotReview
        key={questionId}
        anonymousEnabled={false}
        onClose={() => window.interactDesktop?.close()}
        questionId={questionId}
        sessionId={sessionId}
      />
    </main>
  )
}
