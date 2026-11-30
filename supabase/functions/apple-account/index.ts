// GoTrue verifies the caller before a credential is stored or any Apple revocation is attempted.
const appleIssuer = 'https://appleid.apple.com'
const encoder = new TextEncoder()
const decoder = new TextDecoder()

class Failure extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const encode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
const bytes = (value: string) =>
  Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - value.length % 4) % 4)),
    c => c.charCodeAt(0))
const tokenJson = (part: string) => JSON.parse(decoder.decode(bytes(part)))
const jsonPart = (value: object) => encode(encoder.encode(JSON.stringify(value)))

function setting(name: string) {
  const value = Deno.env.get(name)
  if (!value) throw new Failure(503, 'apple_unavailable', 'Il servizio Apple non è configurato.')
  return value
}

async function clientSecret(clientId: string) {
  const pem = setting('APPLE_PRIVATE_KEY').replaceAll('\\n', '\n')
  const key = await crypto.subtle.importKey('pkcs8',
    bytes(pem.replace(/-----[^-]+-----|\s/g, '')), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const now = Math.floor(Date.now() / 1000)
  const payload = `${jsonPart({ alg: 'ES256', kid: setting('APPLE_KEY_ID') })}.${jsonPart({
    iss: setting('APPLE_TEAM_ID'), sub: clientId, aud: appleIssuer, iat: now, exp: now + 300,
  })}`
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(payload))
  return `${payload}.${encode(new Uint8Array(signature))}`
}

async function appleForm(path: 'token' | 'revoke', parameters: Record<string, string>) {
  const clientId = setting('APPLE_CLIENT_ID')
  const body = new URLSearchParams({ client_id: clientId, client_secret: await clientSecret(clientId), ...parameters })
  return fetch(`${appleIssuer}/auth/${path}`, {
    method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(10000),
  })
}

async function appleSubject(identityToken: string) {
  const [header, payload, signature, extra] = identityToken.split('.')
  if (!header || !payload || !signature || extra !== undefined)
    throw new Failure(400, 'apple_identity', 'Credenziale Apple non valida.')
  const { alg, kid } = tokenJson(header)
  const claims = tokenJson(payload)
  if (alg !== 'RS256' || typeof kid !== 'string' || claims.iss !== appleIssuer ||
      claims.aud !== setting('APPLE_CLIENT_ID') || typeof claims.exp !== 'number' ||
      claims.exp <= Date.now() / 1000 || typeof claims.sub !== 'string')
    throw new Failure(400, 'apple_identity', 'Credenziale Apple non valida.')
  const response = await fetch(`${appleIssuer}/auth/keys`, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Failure(503, 'apple_unavailable', 'Verifica Apple momentaneamente non disponibile.')
  const { keys }: { keys: (JsonWebKey & { kid?: string })[] } = await response.json()
  const jwk = keys.find(key => key.kid === kid && key.kty === 'RSA')
  if (!jwk) throw new Failure(400, 'apple_identity', 'Credenziale Apple non valida.')
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])
  if (!await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, bytes(signature), encoder.encode(`${header}.${payload}`)))
    throw new Failure(400, 'apple_identity', 'Credenziale Apple non valida.')
  return claims.sub as string
}

async function encryptionKey() {
  const raw = bytes(setting('APPLE_TOKEN_ENCRYPTION_KEY'))
  if (raw.length !== 32) throw new Failure(503, 'apple_unavailable', 'La custodia delle credenziali Apple non è configurata.')
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

async function seal(token: string, account: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const result = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(account) },
    await encryptionKey(), encoder.encode(token))
  return `${encode(iv)}.${encode(new Uint8Array(result))}`
}

async function unseal(value: string, account: string) {
  const [iv, ciphertext] = value.split('.')
  const result = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv), additionalData: encoder.encode(account) },
    await encryptionKey(), bytes(ciphertext))
  return decoder.decode(result)
}

async function supabase(path: string, token: string, init: RequestInit = {}, service = false) {
  const key = setting(service ? 'SUPABASE_SERVICE_ROLE_KEY' : 'SUPABASE_ANON_KEY')
  return fetch(`${setting('SUPABASE_URL')}/${path}`, {
    ...init,
    headers: { apikey: key, Authorization: service ? `Bearer ${key}` : token, ...init.headers },
    redirect: 'error', signal: AbortSignal.timeout(10000),
  })
}

const post = (value: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
})

type Identity = { provider: string; provider_id?: string; identity_data?: { sub?: string } }
type User = { id: string; identities?: Identity[] }
type Credential = { version: string; encrypted_token: string; revoked_at: string | null }

async function saveAppleCredential(account: User, code: string) {
  const subjects = account.identities?.filter(identity => identity.provider === 'apple')
    .map(identity => identity.identity_data?.sub ?? identity.provider_id) ?? []
  if (!subjects.length) throw new Failure(403, 'apple_identity', 'L’account non è associato ad Apple.')
  const response = await appleForm('token', { code, grant_type: 'authorization_code' })
  if (!response.ok) {
    if (response.status >= 500) throw new Failure(503, 'apple_unavailable', 'Servizio Apple momentaneamente non disponibile.')
    throw new Failure(400, 'apple_code', 'Il codice Apple non è più valido. Accedi di nuovo.')
  }
  const { refresh_token, id_token } = await response.json()
  if (typeof refresh_token !== 'string' || !refresh_token || typeof id_token !== 'string' ||
      !subjects.includes(await appleSubject(id_token)))
    throw new Failure(403, 'apple_identity', 'La credenziale Apple appartiene a un account diverso.')
  const init = post({
    account_id: account.id, version: crypto.randomUUID(), encrypted_token: await seal(refresh_token, account.id), revoked_at: null,
  })
  const saved = await supabase('rest/v1/apple_revocation_tokens', '', {
    ...init, headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' },
  }, true)
  if (!saved.ok) throw new Failure(502, 'apple_store', 'Impossibile salvare la credenziale Apple.')
}

async function deleteAppleAccount(account: User, session: string, token: string, withShop: boolean) {
  const request = { p_with_shop: withShop }
  const check = await supabase('rest/v1/rpc/account_deletion_method', token, post(request))
  if (!check.ok) {
    const error = await check.json().catch(() => null)
    throw new Failure(check.status, error?.code ?? 'deletion_check', error?.message ?? 'Impossibile verificare la cancellazione.')
  }
  if (await check.json() !== 'apple') throw new Failure(403, 'apple_identity', 'L’account non è associato ad Apple.')
  const filter = `rest/v1/apple_revocation_tokens?account_id=eq.${encodeURIComponent(account.id)}`
  const response = await supabase(`${filter}&select=version,encrypted_token,revoked_at`, '', {}, true)
  if (!response.ok) throw new Failure(502, 'apple_store', 'Impossibile leggere la credenziale Apple.')
  const [credential]: Credential[] = await response.json()
  if (!credential) throw new Failure(428, 'apple_sign_in_required',
    'Accedi con Apple nell’app iPhone e conferma di nuovo l’eliminazione. Se non puoi accedere, usa il contatto nell’informativa.')

  if (!credential.revoked_at) {
    const revoked = await appleForm('revoke', {
      token: await unseal(credential.encrypted_token, account.id), token_type_hint: 'refresh_token',
    })
    if (!revoked.ok) throw new Failure(502, 'apple_revoke', 'Apple non ha confermato la revoca. Riprova o accedi di nuovo con Apple.')
    const marked = await supabase(`${filter}&version=eq.${encodeURIComponent(credential.version)}`, '', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ revoked_at: new Date().toISOString() }),
    }, true)
    if (!marked.ok || (await marked.json()).length !== 1)
      throw new Failure(409, 'apple_retry', 'Riprova a confermare l’eliminazione.')
  }
  const deleted = await supabase('rest/v1/rpc/finish_apple_account_deletion', '', post({
    ...request, p_account: account.id, p_session: session, p_version: credential.version,
  }), true)
  if (!deleted.ok) {
    const error = await deleted.json().catch(() => null)
    throw new Failure(deleted.status, error?.code ?? 'deletion_failed', error?.message ?? 'Impossibile completare l’eliminazione.')
  }
}

Deno.serve(async (request: Request) => {
  const origin = request.headers.get('Origin')
  const allowed = (Deno.env.get('APPLE_ACCOUNT_WEB_ORIGINS') ?? 'https://andreasalami.github.io').split(',').map(x => x.trim())
  if (origin && !allowed.includes(origin)) return new Response(null, { status: 403 })
  const headers = origin ? {
    'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type', Vary: 'Origin',
  } : undefined
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (request.method !== 'POST') return new Response(null, { status: 405, headers })
  try {
    const token = request.headers.get('Authorization')
    if (!token?.startsWith('Bearer ')) throw new Failure(401, 'PT401', 'Accedi di nuovo per continuare.')
    const auth = await supabase('auth/v1/user', token)
    if (!auth.ok) {
      if (auth.status === 401 || auth.status === 403) throw new Failure(401, 'PT401', 'Accedi di nuovo per continuare.')
      throw new Failure(503, 'auth_unavailable', 'Il servizio di accesso non è disponibile. Riprova.')
    }
    const account: User = await auth.json()
    const claims = tokenJson(token.slice(7).split('.')[1]) // already verified by GoTrue above
    if (claims.sub !== account.id || typeof claims.session_id !== 'string')
      throw new Failure(401, 'PT401', 'Accedi di nuovo per continuare.')
    const data = await request.json().catch(() => null)
    if (data?.action === 'save' && typeof data.code === 'string' && data.code.length > 0 && data.code.length <= 2048) {
      await saveAppleCredential(account, data.code)
    } else if (data?.action === 'delete' && typeof data.p_with_shop === 'boolean') {
      await deleteAppleAccount(account, claims.session_id, token, data.p_with_shop)
    } else {
      throw new Failure(400, 'apple_request', 'Richiesta non valida.')
    }
    return new Response(null, { status: 204, headers })
  } catch (error) {
    if (error instanceof Failure)
      return Response.json({ code: error.code, message: error.message }, { status: error.status, headers })
    console.error('Apple account request failed')
    return Response.json({ code: 'apple_unavailable', message: 'Servizio Apple momentaneamente non disponibile.' },
      { status: 502, headers })
  }
})

export {}
