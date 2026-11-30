// The cron signs in with a dedicated secret. Keep verify_jwt off for this function;
// the handler checks the secret before reading configuration or touching the queue.
import { timingSafeEqual } from 'node:crypto'
import webpush from 'npm:web-push@3.6.7'

const endpointPattern = /^https:\/\/(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)+push\.apple\.com|(?:[a-z0-9-]+\.)+notify\.windows\.com)\/[^#]+$/

type Subscription = { endpoint: string; keys: { p256dh: string; auth: string } }
type Delivery = {
  delivery_id: number
  lease_id: string
  kind: string
  title: string
  body: string
  token: string
  ttl: number
}
type Outcome = { result: 'sent' | 'gone' | 'invalid' | 'retry' | 'failed'; error?: string }

function authorized(request: Request) {
  const secret = Deno.env.get('PUSH_CRON_SECRET')
  if (!secret || secret.length < 32) return false
  const encoder = new TextEncoder()
  const expected = encoder.encode(`Bearer ${secret}`)
  const provided = encoder.encode(request.headers.get('authorization') ?? '')
  return provided.length === expected.length && timingSafeEqual(expected, provided)
}

function subscriptionFrom(token: string): Subscription | null {
  try {
    const value = JSON.parse(token)
    if (typeof value?.endpoint !== 'string' || !/^[\x21-\x7e]+$/.test(value.endpoint) ||
      value.endpoint.includes('\\') || !endpointPattern.test(value.endpoint)) return null
    const url = new URL(value.endpoint)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash) return null
    if (typeof value.keys?.p256dh !== 'string' || !/^[A-Za-z0-9_-]{87}=?$/.test(value.keys.p256dh) ||
      typeof value.keys?.auth !== 'string' || !/^[A-Za-z0-9_-]{22}(==)?$/.test(value.keys.auth)) return null
    return value
  } catch {
    return null
  }
}

async function deliver(delivery: Delivery): Promise<Outcome> {
  const subscription = subscriptionFrom(delivery.token)
  if (!subscription) return { result: 'invalid', error: 'invalid_subscription' }

  let details: ReturnType<typeof webpush.generateRequestDetails>
  try {
    const payload = JSON.stringify({ title: delivery.title, body: delivery.body, kind: delivery.kind })
    details = webpush.generateRequestDetails(subscription, payload, {
      TTL: delivery.ttl,
      topic: `bb-${delivery.delivery_id}`,
    })
  } catch {
    return { result: 'invalid', error: 'invalid_subscription_keys' }
  }

  try {
    const headers = new Headers(details.headers as Record<string, string>)
    headers.delete('content-length') // fetch adds the encrypted body's length
    const response = await fetch(subscription.endpoint, {
      method: 'POST', headers, body: new Uint8Array(details.body), redirect: 'manual',
      signal: AbortSignal.timeout(10000),
    })
    if (response.body) void response.body.cancel().catch(() => {})
    if (response.ok) return { result: 'sent' }
    const error = `provider_http_${response.status}`
    if (response.status === 404 || response.status === 410) return { result: 'gone', error }
    if (response.status === 408 || response.status === 429 || response.status >= 500) return { result: 'retry', error }
    return { result: 'failed', error }
  } catch {
    return { result: 'retry', error: 'provider_unavailable' }
  }
}

Deno.serve(async (request: Request) => {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  if (!authorized(request)) return new Response(null, { status: 401 })

  const url = Deno.env.get('SUPABASE_URL')
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  const subject = Deno.env.get('VAPID_SUBJECT')
  const publicKey = Deno.env.get('VAPID_PUBLIC_KEY')
  const privateKey = Deno.env.get('VAPID_PRIVATE_KEY')
  if (!url || !key || !subject || !publicKey || !privateKey) return new Response(null, { status: 503 })

  const rpc = (name: string, body: object) => fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })

  try {
    webpush.setVapidDetails(subject, publicKey, privateKey)
    const claimed = await rpc('claim_web_push_deliveries', {})
    if (!claimed.ok) throw new Error('claim')
    const deliveries: Delivery[] = await claimed.json()
    const settled = await Promise.allSettled(deliveries.map(async delivery => {
      const outcome = await deliver(delivery)
      const response = await rpc('finish_web_push_delivery', {
        p_delivery_id: delivery.delivery_id, p_lease_id: delivery.lease_id,
        p_result: outcome.result, p_error: outcome.error ?? null,
      })
      if (!response.ok || await response.json() !== true) throw new Error('settlement')
    }))
    const processed = settled.filter(result => result.status === 'fulfilled').length
    if (processed !== deliveries.length) console.error('Web Push delivery settlement failed')
    return Response.json({ processed }, { status: processed === deliveries.length ? 200 : 502 })
  } catch {
    console.error('Web Push worker failed')
    return new Response(null, { status: 502 })
  }
})
