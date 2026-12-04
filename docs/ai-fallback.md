# Optional OpenRouter fallback

The default Gemini route is unchanged when no fallback key is configured. To opt in, set the server-side Edge Function secret `INTERACT_OPENROUTER_API_KEY`; optionally set `INTERACT_OPENROUTER_MODEL` (default `google/gemini-3.8-flash`). Never add these values to the frontend or portable app configuration.

With a key configured, supported text, image and WAV requests use one Gemini attempt, followed by one OpenRouter request only on HTTP 404/408/429/5xx, network errors or timeouts. HTTP 400/401/403 responses are not resent. Other file types keep the existing two-model Gemini route. Live captions and real-time interpretation are separate and unaffected. This is an alternate API and billing route, not a guarantee of a different underlying model provider. Enabling it sends supported request content to OpenRouter and can incur its API charges.

A class-wide spoken-answer summary gets a 45-second primary timeout and 60-second fallback timeout; other request profiles retain their defaults. The class summary reads existing individual assessments rather than rerunning each recording.

Offline validation: `node scripts/test-openrouter-fallback.cjs`. Tests mock both providers and do not use API credentials or incur charges.
