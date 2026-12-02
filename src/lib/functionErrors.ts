export async function edgeFunctionErrorMessage(error: unknown, fallback: string) {
  const context = (error as { context?: Response } | null)?.context
  if (context) {
    try {
      const payload = await context.clone().json() as { message?: unknown }
      if (typeof payload.message === 'string' && payload.message.trim()) return payload.message.trim()
    } catch {
      // Not JSON, which is what a function that crashed outright rather than
      // returning a reason looks like. The SDK's own message for that is
      // "Edge Function returned a non-2xx status code", which says nothing a
      // presenter or a maintainer can act on — so say what actually came back.
      try {
        const body = (await context.clone().text()).trim().replace(/\s+/g, ' ')
        if (body) return `${fallback}（HTTP ${context.status}：${body.slice(0, 200)}）`
      } catch {
        // Body already consumed or unreadable; fall through to the status.
      }
      return `${fallback}（HTTP ${context.status}）`
    }
  }
  return error instanceof Error && error.message ? error.message : fallback
}
