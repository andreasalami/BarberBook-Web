// Minimal Supabase client on fetch, no SDK: sessions (anonymous customers, Google owners), token refresh, REST calls.
// Port of BarberBook/Supabase.swift. Auth goes to /auth/v1, data to /rest/v1 (PostgREST). The server filters every
// row by the Row Level Security policies in supabase/schema.sql, so this client holds no authority of its own.
import { SUPABASE_URL as BASE, SUPABASE_KEY as KEY, TURNSTILE_SITE_KEY } from './config.js'

export const SESSION_EXPIRED = 'session_expired'

/** Server error. `code` is the Postgres SQLSTATE for data calls (e.g. 23P01 overlap, 42501 not allowed). */
export class Failure extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code }
}

// Customers keep their anonymous account across browser restarts. Owner credentials
// are scoped to the current tab, which also handles the OAuth redirect.
const PKCE = 'barberbook.pkce'
const storage = {
  get(key, area = 'localStorage') { try { return JSON.parse(globalThis[area].getItem(key)) } catch { return null } },
  set(key, value, area = 'localStorage') {
    try {
      value == null ? globalThis[area].removeItem(key) : globalThis[area].setItem(key, JSON.stringify(value))
      return true
    } catch { return false }
  },
}
const sessionKey = role => `barberbook.session.${role}`
const sessionArea = role => role === 'owner' ? 'sessionStorage' : 'localStorage'
const fallback = new Map()
const revision = { customer: 0, owner: 0 }
let role = 'customer'

export function useRole(r) { role = r === 'owner' ? 'owner' : 'customer' }
const session = (r = role) => fallback.has(r) ? fallback.get(r) : storage.get(sessionKey(r), sessionArea(r))

const legacy = storage.get('barberbook.session')
if (legacy) {
  const target = legacy.user?.is_anonymous === false ? 'owner' : 'customer'
  if (session(target) || storage.set(sessionKey(target), legacy, sessionArea(target))) storage.set('barberbook.session', null)
}
const persistentOwner = storage.get(sessionKey('owner'))
if (persistentOwner) {
  if (!session('owner')) storage.set(sessionKey('owner'), persistentOwner, sessionArea('owner'))
  storage.set(sessionKey('owner'), null)
}

function save(data, target, replaces = false) {
  const value = data && { access_token: data.access_token, refresh_token: data.refresh_token,
    expires_at: data.expires_at, user: { id: data.user.id, is_anonymous: data.user.is_anonymous } }
  if (storage.set(sessionKey(target), value, sessionArea(target))) fallback.delete(target)
  else fallback.set(target, value)
  if (replaces) revision[target]++
  return value
}

export const user = () => session()?.user ?? null

// MARK: Google (OAuth with PKCE, the page of Supabase and Google in this same tab)

/** Where Supabase sends the browser back after Google. Must be listed in Authentication → URL Configuration. */
const callback = () => location.origin + location.pathname

const base64URL = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

/**
 * Owners only. Leaves the page for Google; finishGoogle() completes it on return. A plain sign-in, never linked to the
 * customer's anonymous account: the owner account and the customer account stay two different users.
 */
export async function startGoogle() {
  // PKCE: the code that comes back is useless without `verifier`, which never leaves this browser tab.
  const verifier = base64URL(crypto.getRandomValues(new Uint8Array(32)))
  const challenge = base64URL(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))
  const url = new URL('auth/v1/authorize', BASE + '/')
  for (const [k, v] of [['provider', 'google'], ['redirect_to', callback()], ['code_challenge', challenge], ['code_challenge_method', 's256']])
    url.searchParams.append(k, v)
  if (!storage.set(PKCE, { verifier }, 'sessionStorage'))
    throw new Failure(400, 'session_storage', 'Consenti l’archiviazione nella scheda per accedere con Google.')
  location.assign(url.href)
}

/**
 * On page load. Returns true after a successful Google sign-in, false when this load is not a return from Google.
 * Success: ?code=…  Failure: ?error_code=… or #error_code=…
 */
export async function finishGoogle() {
  const pending = storage.get(PKCE, 'sessionStorage')
  const params = new URLSearchParams(location.search + '&' + location.hash.slice(1))
  if (!pending || !(params.has('code') || params.has('error_code') || params.has('error'))) return false
  storage.set(PKCE, null, 'sessionStorage')
  history.replaceState(null, '', location.pathname)
  const code = params.get('code')
  if (!code) {
    const error = params.get('error_code') ?? params.get('error')
    if (error === 'access_denied') return false // closed or cancelled on Google's page
    throw new Failure(400, error, params.get('error_description') ?? 'Accesso non riuscito.')
  }
  const fresh = await send('POST', 'auth/v1/token', { query: [['grant_type', 'pkce']],
    body: { auth_code: code, code_verifier: pending.verifier }, authorized: false })
  if (fresh?.user?.is_anonymous !== false) throw changedSession()
  const previous = session('owner')
  save(fresh, 'owner', true)
  if (previous?.access_token && previous.access_token !== fresh.access_token)
    revokeSession(previous.access_token).catch(() => {})
  return true
}

const invalidRefreshCodes = new Set([
  'refresh_token_not_found', 'refresh_token_already_used', 'session_not_found', 'session_expired', 'user_not_found',
])
const changedSession = () => new Failure(409, 'session_changed', 'La sessione è cambiata. Riprova dall’account corretto.')
const expiredSession = () => new Failure(401, SESSION_EXPIRED, 'Sessione scaduta. Riapri la schermata o accedi di nuovo.')

function revokeSession(token) {
  return send('POST', 'auth/v1/logout', { query: [['scope', 'local']], authorized: false,
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) })
}

export async function signOut(account) {
  const target = 'owner', version = revision[target]
  if (!account || session(target)?.user.id !== account) return true
  let revoked = true
  try {
    const token = await accessToken(target)
    if (revision[target] !== version || session(target)?.user.id !== account) return false
    await revokeSession(token)
  } catch (e) {
    if (e?.code === SESSION_EXPIRED) return true
    revoked = false
  }
  if (revision[target] === version) save(null, target, true)
  return revoked
}

export async function deleteAccount(withShop, account) {
  const target = role, version = revision[target]
  if (!account || session(target)?.user.id !== account) throw changedSession()
  const token = await accessToken(target)
  const sameSession = () => role === target && revision[target] === version && session(target)?.user.id === account
  if (!sameSession()) throw changedSession()
  const headers = { Authorization: `Bearer ${token}` }
  try {
    await send('POST', 'rest/v1/rpc/delete_me', { body: { p_with_shop: withShop }, headers,
      authorized: false, signal: AbortSignal.timeout(15000) })
  } catch (e) {
    if (e?.code !== 'PT428' || !sameSession()) throw e
    await send('POST', 'functions/v1/apple-account', { body: { action: 'delete', p_with_shop: withShop }, headers,
      authorized: false, signal: AbortSignal.timeout(55000) })
  }
  if (revision[target] === version) save(null, target, true)
}

// Share customer refreshes between tabs when the browser offers Web Locks.
const renewing = {}
async function accessToken(target = role) {
  const current = session(target)
  if (current && current.expires_at > Date.now() / 1000 + 60) return current.access_token
  if (!renewing[target]) {
    const version = revision[target]
    const work = () => renew(target, version)
    const locks = globalThis.navigator?.locks
    const task = target === 'customer' && locks ? locks.request('barberbook-customer-session', work) : work()
    renewing[target] = task.finally(() => { delete renewing[target] })
  }
  const result = await renewing[target]
  if (session(target)?.refresh_token !== result.refresh_token) throw changedSession()
  return result.access_token
}

async function renew(target, version) {
  if (revision[target] !== version) throw changedSession()
  const previous = session(target)
  const unchanged = () => revision[target] === version && session(target)?.refresh_token === previous?.refresh_token
  if (previous?.expires_at > Date.now() / 1000 + 60) return previous
  let fresh
  if (previous) {
    try {
      fresh = await send('POST', 'auth/v1/token', { query: [['grant_type', 'refresh_token']],
        body: { refresh_token: previous.refresh_token }, authorized: false, signal: AbortSignal.timeout(15000) })
    } catch (e) {
      if (!unchanged()) throw changedSession()
      if (!invalidRefreshCodes.has(e?.code)) throw e
      save(null, target, true)
      throw expiredSession()
    }
  } else {
    if (target === 'owner') throw expiredSession()
    const captcha = await captchaToken()
    if (!unchanged()) throw changedSession()
    fresh = await send('POST', 'auth/v1/signup', { authorized: false, signal: AbortSignal.timeout(15000),
      body: captcha ? { gotrue_meta_security: { captcha_token: captcha } } : {} })
  }
  if (!unchanged()) throw changedSession()
  return save(fresh, target)
}

/**
 * Cloudflare Turnstile before a new anonymous account, only when TURNSTILE_SITE_KEY is set (and the secret is in
 * Supabase → Authentication → Bot and Abuse Protection). Usually invisible; sometimes it asks for one tap.
 */
let turnstile = null
async function captchaToken() {
  if (!TURNSTILE_SITE_KEY) return null
  turnstile ??= new Promise((resolve, reject) => document.head.append(Object.assign(document.createElement('script'), {
    src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', onload: () => resolve(window.turnstile),
    onerror: () => { turnstile = null; reject(new Failure(0, 'offline', 'Nessuna connessione a Internet.')) } })))
  const ts = await turnstile
  return new Promise((resolve, reject) => {
    const box = Object.assign(document.createElement('div'), { className: 'captcha' })
    document.body.append(box)
    const done = () => box.remove()
    ts.render(box, { sitekey: TURNSTILE_SITE_KEY, language: 'it',
      callback: token => { done(); resolve(token) },
      'error-callback': () => { done(); reject(new Failure(0, 'captcha', 'Verifica anti-abuso non riuscita. Riprova.')) } })
  })
}

// MARK: Data (PostgREST)

export const select = (table, query) => send('GET', `rest/v1/${table}`, { query })

export async function insert(table, row) {
  const saved = (await send('POST', `rest/v1/${table}`, { body: row, headers: { Prefer: 'return=representation' } }))?.[0]
  if (!saved) throw new Failure(403, '42501', 'Operazione non permessa con questo account.')
  return saved
}

/** Insert or update by primary key. */
export const upsert = (table, row) => send('POST', `rest/v1/${table}`, { body: row, headers: { Prefer: 'resolution=merge-duplicates' } })
export const update = (table, id, row) => send('PATCH', `rest/v1/${table}`, { query: [['id', `eq.${id}`]], body: row })
export const remove = (table, id) => send('DELETE', `rest/v1/${table}`, { query: [['id', `eq.${id}`]] })
/** Delete every row matching PostgREST filters, e.g. [['customer_id', 'eq.…']]. */
export const removeWhere = (table, query) => send('DELETE', `rest/v1/${table}`, { query })
export const rpc = (fn, params) => send('POST', `rest/v1/rpc/${fn}`, { body: params })

/** The request belongs to the account that started it, even if a refresh replaced its session. */
export async function createBooking(request, account) {
  const requestRole = role
  const token = await accessToken(requestRole)
  if (requestRole !== role || session(requestRole)?.user.id !== account)
    throw new Failure(409, 'booking_account_changed', 'La sessione è cambiata. Usa l’account con cui hai iniziato la prenotazione.')
  const body = {
    p_request_id: request.id, p_shop_id: request.shop_id, p_staff_id: request.staff_id,
    p_service_name: request.service_name, p_customer_name: request.customer_name,
    p_starts_at: request.starts_at, p_ends_at: request.ends_at,
  }
  const saved = (await send('POST', 'rest/v1/rpc/book_appointment', {
    body, authorized: false, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15000),
  }))?.[0]
  if (saved?.id !== request.id) throw new Failure(0, 'booking_unknown', 'La conferma della prenotazione non è arrivata.')
  return saved
}

// MARK: HTTP

async function send(method, path, { query = [], body, headers = {}, authorized = true, signal } = {}) {
  const url = new URL(path, BASE + '/')
  // URLSearchParams encodes "+" as %2B, which PostgREST would otherwise read as a space (e.g. in "+01:00").
  query.forEach(([k, v]) => url.searchParams.append(k, v))
  const all = { apikey: KEY, 'Content-Type': 'application/json', ...headers }
  if (authorized) {
    const target = role
    const token = await accessToken(target)
    if (target !== role || session(target)?.access_token !== token) throw changedSession()
    all.Authorization = `Bearer ${token}`
  }
  let response
  try {
    response = await fetch(url, { method, headers: all, signal, body: body === undefined ? undefined : JSON.stringify(body) })
  } catch {
    throw new Failure(0, 'offline', 'Nessuna connessione a Internet.')
  }
  const text = await response.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch {}
  if (!response.ok) {
    // PostgREST: {code, message}. Auth: {code: <HTTP status number>, error_code, msg} or {error, error_description}.
    const j = json ?? {}
    throw new Failure(response.status, typeof j.code === 'string' ? j.code : j.error_code ?? j.error,
      j.message ?? j.msg ?? j.error_description ?? `Errore del server (${response.status}).`)
  }
  return json
}
