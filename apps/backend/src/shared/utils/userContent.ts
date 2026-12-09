import { Request, Response } from 'express'

// PDF viewers run no document script with the page's origin, and the explorer
// embeds gateway PDFs, so PDFs are served unsandboxed.
const SANDBOX_EXEMPT_CONTENT_TYPES = new Set(['application/pdf'])

// A framed file is shown under the embedding site's address, not ours, so it
// may run scripts; the sandbox still keeps it off our origin.
const FRAME_DESTINATIONS = new Set(['iframe', 'frame', 'embed', 'object'])

// The download headers make HTML loaded in a frame an attachment, which
// browsers download instead of rendering.
const FRAMED_INLINE_CONTENT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
])

export const USER_CONTENT_CSP = 'sandbox allow-downloads'
export const FRAMED_USER_CONTENT_CSP = 'sandbox allow-scripts'

const contentTypeEssence = (value: unknown) =>
  typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : ''

// Matched against the whole header rather than its essence, because browsers
// read a comma-separated Content-Type as a list and use its last entry.
const isSandboxExempt = (value: unknown) =>
  typeof value === 'string' &&
  SANDBOX_EXEMPT_CONTENT_TYPES.has(value.toLowerCase())

const isFrameRequest = (req: Request) => {
  const dest = req.headers['sec-fetch-dest']
  return typeof dest === 'string' && FRAME_DESTINATIONS.has(dest.toLowerCase())
}

const isExplicitDownload = (req: Request) =>
  req.query.download === 'true' || req.query.download === ''

const inlineDisposition = (res: Response) => {
  const disposition = res.getHeader('Content-Disposition')
  if (typeof disposition !== 'string') return
  res.setHeader(
    'Content-Disposition',
    disposition.replace(/^attachment\b/, 'inline'),
  )
}

export const applyUserContentHeaders = (req: Request, res: Response) => {
  const contentType = res.getHeader('Content-Type')
  if (isSandboxExempt(contentType)) return
  const essence = contentTypeEssence(contentType)
  res.vary('Sec-Fetch-Dest')
  res.vary('Sec-Fetch-Site')
  res.vary('Service-Worker')

  if (!isFrameRequest(req)) {
    res.setHeader('Content-Security-Policy', USER_CONTENT_CSP)
    return
  }
  res.setHeader('Content-Security-Policy', FRAMED_USER_CONTENT_CSP)
  if (FRAMED_INLINE_CONTENT_TYPES.has(essence) && !isExplicitDownload(req)) {
    inlineDisposition(res)
  }
}

// Modules imported by another site's module service worker are also fetched
// with the serviceworker destination, and must get the file.
const isSameOriginOrUnlabelled = (req: Request) => {
  const site = req.headers['sec-fetch-site']
  return site === undefined || site === 'same-origin'
}

export const isServiceWorkerScriptRequest = (req: Request) =>
  req.headers['service-worker'] === 'script' ||
  (req.headers['sec-fetch-dest'] === 'serviceworker' &&
    isSameOriginOrUnlabelled(req))

// Served in place of any file fetched as a service worker script. Refusing the
// fetch would leave an already installed worker running; replacing it with one
// that unregisters removes it.
export const SERVICE_WORKER_KILL_SWITCH = `self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) =>
  event.waitUntil(self.registration.unregister()),
)
`

export const sendServiceWorkerKillSwitch = (res: Response) => {
  res.status(200)
  res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(SERVICE_WORKER_KILL_SWITCH)
}
