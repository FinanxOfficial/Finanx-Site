# AI Providers and API Keys

Settings, Assistant, Model provider.

| Provider | Notes |
| --- | --- |
| Z.AI | Built in, free-tier GLM model. Needs nothing from you |
| OpenAI | Your key, billed to your account |
| Anthropic | Uses the direct browser access header |
| Google Gemini | Your key |
| OpenRouter | One key for many models |
| Groq | Fast hosted open models |
| Mistral | Your key |
| DeepSeek | Your key |
| Custom | Any OpenAI-compatible chat completions endpoint |

## Connect a provider
1. Pick the provider.
2. Paste the API key. Optionally set a model name; blank uses the provider default shown as placeholder.
3. For Custom, enter the full chat completions URL.
4. Press Test connection. It sends a one-word request and reports latency or the error.
5. Remove key clears it from this device.

## How keys are handled
- Each provider keeps its own key.
- Keys are stored in this browser's local storage only and sent only to that provider's endpoint.
- Requests go from your browser directly to the provider. Finanx has no server in between.
- Anyone with access to your browser profile could read the key. Use a restricted or low-limit key and do not use this on shared computers.

## Browser limitations
Calls are made from the browser, so the provider must allow cross-origin requests. If Test connection fails with a network error, the provider may block browser calls. Use OpenRouter, or a proxy through the Custom endpoint.
