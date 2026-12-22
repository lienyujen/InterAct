import { corsHeaders, jsonResponse } from '../_shared/ai.ts'
import { backendRevision } from '../_shared/backend-revision.ts'

Deno.serve((request) => {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders })
  if (request.method !== 'GET') return jsonResponse({ message: 'Method not allowed' }, 405)
  const response = jsonResponse({ product: 'InterAct', revision: backendRevision })
  response.headers.set('Cache-Control', 'no-store')
  return response
})
