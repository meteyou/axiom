import type { FetchFunction, ImagesOptions, ProviderImages } from '@earendil-works/pi-ai'
import { openrouterImagesApi } from '@earendil-works/pi-ai/api/openrouter-images.lazy'
import { imageTimeoutMessage, NO_IMAGE_RETURNED } from './images-api-http.js'

const ERROR_TEXT_MAX_CHARS = 300

interface HttpFailure {
  status: number
  message: string
}

interface OpenRouterImagesBody {
  error?: unknown
  data?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Non-JSON is expected for error bodies (plain text, gateway HTML). A non-JSON
 * 2xx body is passed to pi-ai unchanged, which then fails the request.
 */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function describeHttpFailure(response: Response, text: string): string {
  const body = tryParseJson(text)
  const message = isRecord(body)
    ? [isRecord(body.error) ? body.error.message : body.error, body.message]
        .find((value): value is string => typeof value === 'string' && value.trim() !== '')
    : undefined
  if (message) return message.trim()
  const trimmed = text.trim()
  if (!trimmed || trimmed.startsWith('<')) return response.statusText || 'Request failed'
  return trimmed.slice(0, ERROR_TEXT_MAX_CHARS)
}

const MAGIC_BYTES: Array<{ mimeType: string; matches: (bytes: Buffer) => boolean }> = [
  { mimeType: 'image/png', matches: b => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  { mimeType: 'image/jpeg', matches: b => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { mimeType: 'image/gif', matches: b => b.subarray(0, 4).toString('latin1') === 'GIF8' },
  { mimeType: 'image/webp', matches: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  { mimeType: 'image/svg+xml', matches: b => /^\s*(<\?xml|<svg)/.test(b.subarray(0, 64).toString('utf8')) },
]

function sniffImageMimeType(base64: string): string {
  const head = Buffer.from(base64.slice(0, 96), 'base64')
  return MAGIC_BYTES.find(entry => entry.matches(head))?.mimeType ?? 'image/png'
}

function hasMediaType(entry: Record<string, unknown>): boolean {
  return typeof entry.media_type === 'string' && entry.media_type.trim() !== ''
}

function isInlineImage(entry: unknown): entry is Record<string, unknown> & { b64_json: string } {
  return isRecord(entry) && typeof entry.b64_json === 'string' && entry.b64_json !== ''
}

function rebuildResponse(response: Response, body: unknown): Response {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(JSON.stringify(body), { status: response.status, statusText: response.statusText, headers })
}

interface RequestObservation {
  httpFailure?: HttpFailure
  returnedNoImage: boolean
  signal?: AbortSignal
}

function withMediaTypes(data: unknown[]): unknown[] {
  return data.map(entry => (isInlineImage(entry) && !entry.b64_json.startsWith('data:') && !hasMediaType(entry)
    ? { ...entry, media_type: sniffImageMimeType(entry.b64_json) }
    : entry))
}

function observingFetch(baseFetch: FetchFunction, observation: RequestObservation): FetchFunction {
  return async (url, init) => {
    observation.signal = init?.signal ?? undefined
    const response = await baseFetch(url, init)
    const text = await response.text()
    const passThrough = () => new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
    if (!response.ok) {
      observation.httpFailure = { status: response.status, message: describeHttpFailure(response, text) }
      return passThrough()
    }
    const body = tryParseJson(text)
    if (!isRecord(body)) return passThrough()
    const { error, data } = body as OpenRouterImagesBody
    if (!Array.isArray(data)) {
      observation.returnedNoImage = error === undefined
      return passThrough()
    }
    observation.returnedNoImage = error === undefined && !data.some(isInlineImage)
    return rebuildResponse(response, { ...body, data: withMediaTypes(data) })
  }
}

function timedOut(observation: RequestObservation, callerSignal: AbortSignal | undefined): boolean {
  const { signal } = observation
  return signal?.aborted === true && !callerSignal?.aborted
    && (signal.reason as { name?: unknown } | undefined)?.name === 'TimeoutError'
}

function describeFailure(observation: RequestObservation, options: ImagesOptions | undefined): string | undefined {
  if (timedOut(observation, options?.signal)) return imageTimeoutMessage(options?.timeoutMs)
  if (observation.httpFailure) return `HTTP ${observation.httpFailure.status}: ${observation.httpFailure.message}`
  return observation.returnedNoImage ? NO_IMAGE_RETURNED : undefined
}

/**
 * pi-ai's `openrouter-images`, adjusted where it regressed against Axiom's
 * former client: a billed image without `media_type` was discarded, error
 * texts carried the raw (possibly HTML) body, and the "no image" and timeout
 * texts lost their hints. Everything is decided from the HTTP status, the
 * body shape and the abort signal, never from pi-ai's message strings.
 */
export function openRouterImagesApi(): ProviderImages {
  const upstream = openrouterImagesApi()
  return {
    async generateImages(model, context, options) {
      const observation: RequestObservation = { returnedNoImage: false }
      const fetch = observingFetch(options?.fetch ?? globalThis.fetch, observation)
      const result = await upstream.generateImages(model, context, { ...options, fetch })
      if (result.stopReason === 'error') result.errorMessage = describeFailure(observation, options) ?? result.errorMessage
      return result
    },
  }
}
