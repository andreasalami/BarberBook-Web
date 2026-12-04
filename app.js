// BarberBook on the web: same screens and rules as the iPhone app (BarberBook/*.swift), same Supabase backend.
// The user picks a role on first visit. Customers open shops by code or QR link (kept in a list in this browser) and
// book with an anonymous account; owners sign in with Google and manage their own shop. The two roles are two
// different accounts, never one acting as the other. The server enforces who may do what (RLS).
import * as api from './api.js'
import { VAPID_PUBLIC_KEY } from './config.js'
import { addDays, cents, dayText, dayValue, defaultWeek, freeStarts, fullDate, hhmm, ics, longDay, parseDay, priceText as formatPrice,
  normalizeCode, rome, romeDate, sameDay, shopCode, shortDate, startOfDay, STEP, time, isOutside } from './logic.js'
import { qrDataURL } from './qr.js'

// MARK: Storage (UserDefaults on the iPhone)

const area = persistent => { try { return persistent ? localStorage : sessionStorage } catch { return null } }
const pref = (key, persistent = true) => ({
  get: () => { try { return area(persistent)?.getItem(key) ?? null } catch { return null } },
  set: v => { try { v == null ? area(persistent)?.removeItem(key) : area(persistent)?.setItem(key, v) } catch {} },
})
const ROLE = pref('barberbook.role'), SHOP_CODE = pref('barberbook.shopCode'), NAME = pref('barberbook.customerName')
const SHOPS = pref('barberbook.shops')
/** Set when the user switches from customer to owner in this tab: the owner area shows customers' names, so it asks
 *  for Google again even if a session exists. A fresh visit as owner does not ask. */
const OWNER_SIGN_IN = pref('barberbook.ownerSignIn', false)
const DEMO = pref('barberbook.demo', false)
const THEME = pref('barberbook.theme')

// Keep the exact request in this tab across a reload while the server outcome is unknown.
const bookingRequestStorage = account => pref(`barberbook.bookingRequest.${account}`, false)
function restoreBookingRequest(account) {
  if (demo || !account) return null
  try {
    const request = JSON.parse(bookingRequestStorage(account).get())
    return typeof request?.id === 'string' && Number.isFinite(Date.parse(request.starts_at)) ? request : null
  } catch { return null }
}


/** '' follows the system; 'light' or 'dark' is the user's choice from the account menu. */
const THEMES = [['', 'Auto'], ['light', 'Chiaro'], ['dark', 'Scuro']]
const THEME_COLOR = { light: '#ffffff', dark: '#111214' }
const currentTheme = () => { const t = THEME.get(); return THEMES.some(([v]) => v === t) ? t : '' }
function applyTheme() {
  const theme = currentTheme(), root = document.documentElement
  if (theme) root.dataset.theme = theme
  else delete root.dataset.theme
  // The browser bar: one meta per system scheme; a chosen theme paints both.
  for (const meta of document.querySelectorAll('meta[name="theme-color"]'))
    meta.content = THEME_COLOR[theme || (meta.media.includes('dark') ? 'dark' : 'light')]
}
applyTheme()
// iOS Safari shows :active (the pressed booking button) only when the page listens to touches.
document.addEventListener('touchstart', () => {}, { passive: true })

/** Open the site with ?demo to try every screen with in-memory data and no network (as `-demo YES` on the iPhone). */
const demo = new URLSearchParams(location.search).has('demo') || DEMO.get() === '1'
if (demo) DEMO.set('1')
const D = demo ? demoData() : null

const S = {
  phase: 'loading', failMessage: '',
  role: ROLE.get() ?? '',
  /** Customer: the shop opened by code. Owner: their own shop (null until created). */
  shop: null, staff: [], services: [],
  /** Owner: signed in with Google. Customers are always anonymous. */
  signedIn: false,
  ownerSignInRequired: OWNER_SIGN_IN.get() === '1',
  tab: { customer: 'book', owner: 'agenda' },
  form: null, mine: [], newStaff: '',
  agenda: { start: startOfDay(new Date()), bookings: [] },
  /** Owner: customers blocked from the shop; Web Push state of this browser (see refreshPushState). */
  blocked: [], push: '',
}
api.useRole(S.role)

const SLOT_TAKEN = 'Questo orario è appena stato preso. Scegline un altro.'
const SPAN = 5

function setOwnerSignInRequired(value) { S.ownerSignInRequired = value; OWNER_SIGN_IN.set(value ? '1' : null) }
function setRole(role) { S.role = role; ROLE.set(role || null); api.useRole(role); load() }

/** Goes straight to the other role; the "Sono un cliente / Sono il titolare" screen is only for the first visit. */
function switchRole() {
  if (S.role === 'owner') return setRole('customer')
  setOwnerSignInRequired(true) // identify again before showing customers' names
  setRole('owner')
}
const switchRoleLabel = () => S.role === 'owner' ? 'Passa a Cliente' : 'Passa a Negoziante'

// MARK: Loading

let loadID = 0

async function load() {
  const id = ++loadID, role = S.role, code = SHOP_CODE.get()
  Object.assign(S, { phase: 'loading', shop: null, staff: [], services: [], form: null, mine: [] })
  render()
  try {
    let shop = null
    if (demo) {
      S.signedIn = true
      shop = role === 'owner' ? D.shop : D.shop.code === code ? D.shop : null
    } else {
      const user = api.user()
      S.signedIn = user?.is_anonymous === false
      if (role === 'owner' && user && S.signedIn) shop = (await api.select('shops', [['owner_id', `eq.${user.id}`]]))[0] ?? null
      else if (role === 'customer' && code) shop = (await api.select('shops', [['code', `eq.${code}`]]))[0] ?? null
    }
    if (id !== loadID) return // a newer load replaced this one
    S.shop = shop
    if (role === 'customer' && code && !shop) {
      SHOP_CODE.set(null)
      forgetShop(code)
      showAlert('Attenzione', `Nessun negozio trovato con il codice ${code}.`)
    }
    if (role === 'customer' && shop) rememberShop(shop)
    if (shop) await reloadCatalog()
    if (id !== loadID) return
    S.phase = 'ready'
  } catch (e) {
    if (id !== loadID) return
    if (isExpired(e)) S.signedIn = false
    S.phase = 'failed'
    S.failMessage = message(e)
  }
  render()
  enterTab()
}

async function reloadCatalog() {
  if (!S.shop) return
  if (demo) { S.staff = [...D.staff]; S.services = [...D.services]; return }
  const filter = [['shop_id', `eq.${S.shop.id}`], ['order', 'name']]
  ;[S.staff, S.services] = await Promise.all([api.select('staff', filter), api.select('services', filter)])
}

/** The shop's hours, staff and services again: the owner may have changed them since the page opened,
 *  and the server refuses bookings that no longer match them. */
async function refreshShop(quiet = false) {
  const code = S.shop?.code
  if (demo || !code) return
  const work = async () => {
    const fresh = (await api.select('shops', [['code', `eq.${code}`]]))[0]
    if (fresh) S.shop = fresh
    await reloadCatalog()
  }
  if (quiet) { try { await work() } catch {} } else await run(work)
}

const staffName = id => S.staff.find(s => s.id === id)?.name ?? '—'

/** ponytail: today's list price, matched by service name; null if the service was renamed or removed.
 *  Store the price on the booking if price history ever matters (receipts, price changes). */
function bookingPrice(b) {
  const c = b.shops?.services?.find(s => s.name === b.service_name)?.price_cents
    ?? S.services.find(s => s.shop_id === b.shop_id && s.name === b.service_name)?.price_cents
  return c == null ? null : formatPrice(c)
}

// MARK: Customer: pick a shop

/** The customer's shops (code and name) in this browser: every QR scanned or code typed adds one. */
function favorites() {
  try { const list = JSON.parse(SHOPS.get()); return Array.isArray(list) ? list.filter(x => typeof x?.code === 'string') : [] }
  catch { return [] }
}
function rememberShop(shop) {
  const list = favorites(), known = list.find(x => x.code === shop.code)
  if (known) known.name = shop.name
  else list.push({ code: shop.code, name: shop.name })
  SHOPS.set(JSON.stringify(list.slice(-30)))
}
function forgetShop(code) { SHOPS.set(JSON.stringify(favorites().filter(x => x.code !== code))) }

function openShop(raw) {
  const code = normalizeCode(raw)
  if (!code) return showAlert('Attenzione', 'Codice non valido.')
  SHOP_CODE.set(code)
  load()
}

function leaveShop() {
  SHOP_CODE.set(null)
  Object.assign(S, { shop: null, staff: [], services: [], form: null, mine: [] })
  render()
}

/** What the QR code in the shop opens: this site on that shop. Any phone camera reads it, no app needed. */
const shopLink = code => `${location.origin}${location.pathname}?shop=${code}${demo ? '&demo' : ''}`

// MARK: Account (owners and customers)

/** Owners only. Leaves the page for Google; boot() completes the sign-in on return. The demo never touches the real
 *  server: on a public site it would leave users behind (the iPhone demo is only on developers' phones). */
const signInWithGoogle = () => demo
  ? showAlert('Demo', "Nella demo l'accesso con Google non è disponibile. Apri il sito senza ?demo per usarlo davvero.")
  : run(() => api.startGoogle())

async function signOut() {
  if (!demo) {
    const account = api.user()?.id
    await disablePush(true)
    if (!await api.signOut(account))
      showAlert('Sessione', 'Hai effettuato l’uscita da questa scheda. La revoca sul server non è stata confermata.')
  }
  load()
}

async function deleteAccount(isOwner, withShop, account) {
  if (!demo) {
    if (account !== api.user()?.id) {
      showAlert('Attenzione', 'La sessione è cambiata. Conferma di nuovo dall’account corretto.')
      return false
    }
    try {
      if (account) await api.deleteAccount(withShop, account)
      else if (isOwner) throw new api.Failure(412, 'PT412', 'Accedi di nuovo e conferma l’eliminazione.')
    } catch (e) {
      if (isOwner && ['PT401', 'PT412', api.SESSION_EXPIRED].includes(e?.code)) {
        setOwnerSignInRequired(true)
        render()
      }
      handle(e)
      return false
    }
    if (account) bookingRequestStorage(account).set(null)
    if (isOwner) {
      const subscription = await pushSubscription().catch(() => null)
      await subscription?.unsubscribe().catch(() => {})
    }
  }
  if (!isOwner) { SHOP_CODE.set(null); NAME.set(null); SHOPS.set(null) }
  leaveShop()
  return true
}

async function createShop(name) {
  if (demo) { S.shop = D.shop; await reloadCatalog(); render(); return }
  // ponytail: a random code collision (1 in ~10^9 per shop) fails the insert; the owner just taps again.
  const created = await attempt(() => api.insert('shops', { name, week: defaultWeek() }))
  if (!created) return
  S.shop = created
  await run(reloadCatalog)
  render()
  enterTab()
}

async function saveShop(updated) {
  if (demo) { D.shop = updated; S.shop = updated; return true }
  if (!(await run(() => api.update('shops', updated.id, { name: updated.name, week: updated.week })))) return false
  S.shop = updated
  return true
}

async function saveStaff(member) {
  let saved = true
  if (demo) { D.staff.push(member); S.staff = [...D.staff] }
  else saved = await run(async () => { await api.upsert('staff', member); await reloadCatalog() })
  render()
  return saved
}

async function saveService(service) {
  if (demo) {
    D.services = D.services.filter(s => s.id !== service.id).concat(service).sort((a, b) => a.name.localeCompare(b.name))
    S.services = [...D.services]
    return true
  }
  return run(async () => { await api.upsert('services', service); await reloadCatalog() })
}

/** Upcoming bookings of one staff member, which go with them when they are deleted (on delete cascade).
 *  null when the count could not be read: the caller must not delete without it. */
async function upcomingBookings(staffID) {
  if (demo) return D.bookings.filter(b => b.staff_id === staffID && b.ends_at > new Date()).length
  const rows = await attempt(() => api.select('bookings', [['select', 'id'], ['staff_id', `eq.${staffID}`],
    ['ends_at', `gt.${new Date().toISOString()}`]]))
  return rows?.length ?? null
}

/** `table` is "staff" or "services". */
async function deleteRow(table, id) {
  if (demo) {
    D.staff = D.staff.filter(s => s.id !== id)
    D.bookings = D.bookings.filter(b => b.staff_id !== id) // as the server does
    D.services = D.services.filter(s => s.id !== id)
    S.staff = [...D.staff]; S.services = [...D.services]
  } else await run(async () => { await api.remove(table, id); await reloadCatalog() })
  render()
}

// MARK: Bookings

const toBooking = b => ({ ...b, starts_at: new Date(b.starts_at), ends_at: new Date(b.ends_at) })

/** Busy intervals of one staff member on `day`, without names (database function `busy`).
 *  null on failure: the form must not show every time as free. */
async function busy(staffID, day, quiet = false) {
  const from = startOfDay(day), to = addDays(from, 1)
  if (demo) return D.bookings.filter(b => b.staff_id === staffID && b.starts_at < to && b.ends_at > from)
    .map(b => ({ start: b.starts_at, end: b.ends_at }))
  const work = () => api.rpc('busy', { p_staff: staffID, p_from: from.toISOString(), p_to: to.toISOString() })
  let rows = null
  if (quiet) { try { rows = await work() } catch {} } else rows = await attempt(work)
  return rows?.map(r => ({ start: new Date(r.starts_at), end: new Date(r.ends_at) })) ?? null
}

function makeBooking(f, service) {
  return { id: crypto.randomUUID(), shop_id: f.shopID, staff_id: f.staffID, service_name: service.name,
    customer_name: f.name.trim(), starts_at: f.slot.toISOString(),
    ends_at: new Date(f.slot.getTime() + service.minutes * 60000).toISOString() }
}

async function book(request, account, isOwner) {
  if (!demo) return toBooking(await api.createBooking(request, account))
  const booking = toBooking(request)
  const saved = D.bookings.find(b => b.id === booking.id)
  if (saved) return saved
  if (D.bookings.some(b => b.staff_id === booking.staff_id && b.starts_at < booking.ends_at && b.ends_at > booking.starts_at))
    throw new api.Failure(409, '23P01', SLOT_TAKEN)
  D.bookings.push({ ...booking, customer_id: isOwner ? null : 'demo-me',
    staff: { name: staffName(booking.staff_id) }, shops: { name: D.shop.name } })
  if (isOwner) D.ownerBookings.add(booking.id)
  return booking
}

async function cancel(booking) {
  if (demo) { D.bookings = D.bookings.filter(b => b.id !== booking.id); return true }
  return run(() => api.remove('bookings', booking.id))
}

/** Owner agenda: every booking of the shop starting in the `days` days from `from`. null on failure, so the agenda
 *  keeps what it shows instead of looking free. `quiet`: background refresh, no alert (it would pop up offline). */
async function agendaBookings(from, days, quiet = false) {
  const to = addDays(from, days)
  if (demo) return D.bookings.filter(b => b.starts_at >= from && b.starts_at < to).sort((a, b) => a.starts_at - b.starts_at)
  if (!S.shop) return []
  // No embedded price list here: the owner already has it in `services` (see bookingPrice).
  const query = [['select', '*,staff(name)'], ['shop_id', `eq.${S.shop.id}`], ['starts_at', `gte.${from.toISOString()}`],
    ['starts_at', `lt.${to.toISOString()}`], ['order', 'starts_at']]
  const work = async () => (await api.select('bookings', query)).map(toBooking)
  if (quiet) { try { return await work() } catch { return null } }
  return attempt(work)
}

/** Customer: own upcoming (and in progress) bookings in every shop. null on failure, so the list keeps what it shows. */
async function myBookings() {
  const now = new Date()
  if (demo) return D.bookings.filter(b => b.ends_at > now && !D.ownerBookings.has(b.id)).sort((a, b) => a.starts_at - b.starts_at)
  const me = api.user()?.id
  if (!me) return []
  return await attempt(async () => (await api.select('bookings', [['select', '*,shops(name,services(name,price_cents)),staff(name)'],
    ['customer_id', `eq.${me}`], ['ends_at', `gt.${now.toISOString()}`], ['order', 'starts_at']])).map(toBooking))
}

/** Calendar file with an alarm one hour before: the web stand-in for the iPhone's local reminder. */
function addToCalendar(b) {
  const file = ics({ id: b.id, title: `${b.service_name} · ${b.shops?.name ?? S.shop?.name ?? 'BarberBook'}`,
    detail: `con ${b.staff?.name ?? staffName(b.staff_id)}`, start: b.starts_at, end: b.ends_at })
  const url = URL.createObjectURL(new Blob([file], { type: 'text/calendar' }))
  const link = h('a', { href: url, download: 'appuntamento.ics' })
  document.body.append(link); link.click(); link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

// MARK: Errors

async function run(work) {
  try { await work(); return true } catch (e) { handle(e); return false }
}
async function attempt(work) {
  try { return await work() } catch (e) { handle(e); return null }
}
function handle(e) {
  if (isExpired(e)) { S.signedIn = false; render() } // owners go back to the sign-in screen
  showAlert('Attenzione', message(e))
}
const isExpired = e => e instanceof api.Failure && e.code === api.SESSION_EXPIRED

function message(e) {
  if (!(e instanceof api.Failure)) return e?.message ?? String(e)
  switch (e.code) {
    case '23P01': return SLOT_TAKEN
    // Table checks answer in English ("new row … violates check constraint"); the booking rules answer in Italian.
    case '23514': return e.message.startsWith('new row') ? 'Testo troppo lungo o dati non validi.' : e.message
    case api.SESSION_EXPIRED: case 'offline': return e.message
    case '23505': return 'Esiste già. Aggiorna e riprova.'
    case '42501': return 'Operazione non permessa con questo account.'
    case 'PT401': case 'PT412': case 'apple_sign_in_required': return e.message
    case 'validation_failed':
      if (e.message.includes('provider is not enabled')) return 'Accesso con Google non ancora attivo su Supabase (Authentication → Sign In / Providers → Google).'
      break
    case 'manual_linking_disabled':
      return 'Collegamento account disattivato su Supabase (Authentication → Sign In / Providers → Allow manual linking).'
  }
  return e.status === 401 ? 'Sessione scaduta. Accedi di nuovo.' : e.message
}

// MARK: DOM helpers

/** Element with properties (booleans and `value` as properties, the rest as attributes, on* as listeners). */
function h(tag, props, ...children) {
  const el = document.createElement(tag)
  el.append(...children.flat(Infinity).filter(c => c != null && c !== false && c !== '')
    .map(c => c instanceof Node ? c : document.createTextNode(String(c))))
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false && !(k in el)) continue
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'class') el.className = v
    else if (k === 'value' || typeof v === 'boolean') el[k] = v
    else el.setAttribute(k, String(v))
  }
  return el
}

const ICON = {
  calendar: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  store: 'M4 10h16l-1.5-5h-13zM5 10v10h14V10M10 20v-5h4v5',
  scissors: 'M6 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.6 7.6 20 19M8.6 16.4 20 5',
  list: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  person: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  plus: 'M12 5v14M5 12h14',
  more: 'M6 12h.01M12 12h.01M18 12h.01',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
  swap: 'M4 8h15l-4-4M20 16H5l4 4',
  login: 'M14 4h5v16h-5M10 8l4 4-4 4M14 12H4',
  logout: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  theme: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v18',
  shield: 'M12 3l7 3v6c0 4-3 7-7 9-4-2-7-5-7-9V6z',
  qr: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2zM18 18h2v2h-2z',
}
function icon(name) {
  const NS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path')
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('class', 'icon')
  path.setAttribute('d', ICON[name])
  svg.append(path)
  return svg
}

const page = (...children) => h('main', { class: 'page' }, children)
const section = (title, ...content) => h('section', { class: 'group' }, title && h('h2', {}, title), content)
const header = (title, ...actions) => h('header', { class: 'bar' }, h('h1', {}, title), h('div', { class: 'actions' }, actions))
const textButton = (label, onclick, cls = 'link') => h('button', { type: 'button', class: cls, onclick }, label)
const plural = n => n === 1 ? '1 appuntamento' : `${n} appuntamenti`

/** Alerts and action menus. Each gets its own <dialog>, so a queued one never receives the previous one's events. */
let alerts = Promise.resolve()
function showAlert(title, text, buttons = [{ label: 'OK', value: true }]) {
  const list = buttons.filter(Boolean)
  const show = () => new Promise(resolve => {
    let settled = false
    const dlg = h('dialog', { class: 'alert' })
    const finish = value => { if (settled) return; settled = true; if (dlg.open) dlg.close(); resolve(value) }
    dlg.append(h('div', { class: 'alert-box' }, title && h('h2', {}, title), text && h('p', {}, text),
      h('div', { class: list.length > 2 ? 'alert-buttons vertical' : 'alert-buttons' }, list.map(b =>
        h('button', { type: 'button', class: ['alert-button', b.destructive && 'danger', b.cancel && 'cancel'].filter(Boolean).join(' '),
          onclick: () => { b.action?.(); finish(b.value ?? null) } }, b.label)))))
    dlg.addEventListener('close', () => { dlg.remove(); finish(list.find(b => b.cancel)?.value ?? null) })
    dlg.addEventListener('click', e => { if (e.target === dlg && list.some(b => b.cancel)) dlg.close() })
    document.body.append(dlg)
    dlg.showModal()
  })
  const result = alerts.then(show)
  alerts = result.catch(() => {})
  return result
}
const confirmBox = (title, text, label) =>
  showAlert(title, text, [{ label, value: true, destructive: true }, { label: 'Annulla', value: false, cancel: true }])

/** Sheets (forms over the current screen). `build` is called again by renderSheet() after a change. */
let sheet = null
function openSheet(build, onClose) {
  closeSheet()
  const dlg = h('dialog', { class: 'sheet' })
  sheet = { dlg, build }
  dlg.addEventListener('close', () => { dlg.remove(); if (sheet?.dlg === dlg) sheet = null; onClose?.() })
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close() })
  document.body.append(dlg)
  renderSheet()
  dlg.showModal()
}
function renderSheet() { sheet?.dlg.replaceChildren(sheet.build()) }
function closeSheet() { sheet?.dlg.close() }
const sheetPage = (title, actions, ...content) =>
  h('div', { class: 'sheet-page' }, header(title, actions), h('div', { class: 'sheet-body' }, content))
const closeButton = () => textButton('Chiudi', closeSheet)

// MARK: Screens

function render() { document.getElementById('app').replaceChildren(view()) }

function view() {
  if (S.phase === 'loading') return h('main', { class: 'hero' }, h('p', { class: 'secondary' }, 'Caricamento…'))
  if (S.phase === 'failed') return h('main', { class: 'hero' }, h('h1', {}, 'Impossibile caricare'),
    h('p', { class: 'secondary' }, S.failMessage), textButton('Riprova', load, 'primary'), textButton(switchRoleLabel(), switchRole))
  if (S.role === 'owner') {
    if (!S.signedIn || S.ownerSignInRequired) return ownerSignInView()
    if (!S.shop) return setupView()
    return tabs('owner', [['agenda', 'Agenda', 'calendar', agendaView], ['settings', 'Negozio', 'store', settingsView]])
  }
  if (S.role === 'customer')
    return tabs('customer', [['book', 'Prenota', 'scissors', S.shop ? bookView : shopPickerView], ['mine', 'Le mie', 'list', mineView]])
  return roleChoiceView()
}

function tabs(role, items) {
  const current = S.tab[role]
  return h('div', { class: 'tabbed' }, items.find(i => i[0] === current)[3](),
    h('nav', { class: 'tabbar', 'aria-label': 'Sezioni' }, items.map(([id, label, glyph]) =>
      h('button', { type: 'button', class: id === current ? 'tab active' : 'tab', 'aria-current': id === current ? 'page' : null,
        onclick: () => { S.tab[role] = id; render(); enterTab(); scrollTo(0, 0) } }, icon(glyph), h('span', {}, label)))))
}

/** Loads what the visible tab shows (SwiftUI's .task on each tab). */
function enterTab() {
  if (S.phase !== 'ready') return
  const tab = S.tab[S.role]
  if (S.role === 'customer' && tab === 'mine') reloadMine()
  if (S.role === 'customer' && tab === 'book' && S.shop) { S.form ??= newForm(false); loadSlots(S.form, render) }
  if (agendaVisible()) reloadAgenda()
  if (S.role === 'owner' && S.signedIn && !S.ownerSignInRequired && S.shop) // blocked list for the agenda's detail, push state for settings
    Promise.all([loadBlocked(true), refreshPushState()]).then(render)
}

/** First screen: the user says whether they are a customer or the owner. Stored in this browser. */
function roleChoiceView() {
  const role = (title, subtitle, glyph, onclick) => h('button', { type: 'button', class: 'role card', onclick },
    icon(glyph), h('span', { class: 'role-text' }, h('strong', {}, title), h('span', { class: 'secondary' }, subtitle)), icon('right'))
  return h('main', { class: 'hero' },
    h('img', { src: 'icon-512.png', alt: '', class: 'logo', width: '96', height: '96' }),
    h('h1', {}, 'BarberBook'),
    h('p', { class: 'secondary' }, "Come vuoi usare l'app?"),
    h('div', { class: 'stack' },
      role('Sono un cliente', 'Prenota e gestisci i tuoi appuntamenti', 'person', () => setRole('customer')),
      role('Sono il titolare', "Crea il tuo negozio e gestisci l'agenda", 'store', () => setRole('owner'))),
    h('p', { class: 'footnote secondary' }, 'Puoi cambiare profilo in qualsiasi momento.'))
}

/** Customer: the shops already opened in this browser, as cards; + adds one by code. Without saved shops it goes
 *  straight to the code field. The QR code in the shop opens the site already on the shop and adds it to the list. */
function shopPickerView() {
  const list = favorites()
  if (!list.length) return page(header('Il tuo negozio', accountButton()), codeForm())
  return page(header('I tuoi negozi',
      h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Aggiungi negozio',
        onclick: () => openSheet(() => sheetPage('Nuovo negozio', closeButton(), codeForm())) }, icon('plus')),
      accountButton()),
    h('div', { class: 'card-grid' }, list.map(x => h('article', { class: 'card booking-card shop-card' },
      h('button', { type: 'button', class: 'row-link grow', onclick: () => openShop(x.code) },
        h('span', { class: 'strong' }, x.name), h('span', { class: 'secondary mono' }, x.code)),
      h('button', { type: 'button', class: 'link danger', 'aria-label': `Togli ${x.name} dalla lista`,
        onclick: () => { forgetShop(x.code); render() } }, 'Togli')))))
}

/** The code field: on the first visit, or from + in the list of shops. */
function codeForm() {
  let code = ''
  const open = h('button', { type: 'submit', class: 'primary', disabled: true }, 'Apri il negozio')
  return h('form', { onsubmit: e => { e.preventDefault(); if (code.trim().length >= 4) { closeSheet(); openShop(code) } } },
    section(null, h('div', { class: 'card code-row' }, h('input', { class: 'code-input', placeholder: 'Codice negozio',
      'aria-label': 'Codice del negozio', autocapitalize: 'characters', autocomplete: 'off', autocorrect: 'off', spellcheck: false,
      maxlength: '12', oninput: e => { code = e.target.value; open.disabled = code.trim().length < 4 } }),
      cameraSupported() && h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Scansiona il QR del negozio',
        title: 'Scansiona il QR del negozio', onclick: scanQR }, icon('qr'))),
    h('p', { class: 'footer' }, demo ? 'Demo: usa il codice BARBA2.'
      : cameraSupported() ? 'Il codice te lo dà il negozio. Oppure tocca il simbolo del QR e inquadra quello del negozio.'
      : 'Il codice te lo dà il negozio. Puoi anche inquadrare il QR del negozio con la fotocamera del telefono.')),
    open)
}

// MARK: Customer: scan the shop's QR inside the page

/** Needs HTTPS (or localhost): elsewhere the browser hides the camera, and the button with it. */
const cameraSupported = () => !!navigator.mediaDevices?.getUserMedia

/** Returns a function that reads the text of a QR in a video frame, or null. The browser's own reader where it has
 *  one (Chrome on Android); else jsQR, copied in vendor/ and loaded only now (Safari has no BarcodeDetector). */
async function qrReader() {
  if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats().catch(() => [])).includes('qr_code')) {
    const detector = new BarcodeDetector({ formats: ['qr_code'] })
    return async video => (await detector.detect(video))[0]?.rawValue ?? null
  }
  if (!window.jsQR) await new Promise((resolve, reject) =>
    document.head.append(h('script', { src: 'vendor/jsQR.js', onload: resolve, onerror: reject })))
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true })
  return video => {
    const scale = Math.min(1, 640 / video.videoWidth) // smaller frames read faster on older phones
    canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale)
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
    const frame = ctx.getImageData(0, 0, canvas.width, canvas.height)
    return window.jsQR(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' })?.data ?? null
  }
}

/** One scanner at a time: a second tap while jsQR or the camera is starting would open a second camera stream. */
let scanning = false
async function scanQR() {
  if (scanning) return
  scanning = true
  try { await scan() } finally { scanning = false }
}

/** The back camera in a sheet over the code form, until it reads a shop's QR (then opens the shop) or Annulla.
 *  Frames stay in the page: nothing is recorded or sent. */
async function scan() {
  let read, stream
  try { read = await qrReader() } catch { return showAlert('Attenzione', 'Impossibile avviare il lettore di QR. Ricarica la pagina e riprova.') }
  try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false }) }
  catch (e) {
    return showAlert('Fotocamera', e?.name === 'NotAllowedError'
      ? 'Il browser non ha il permesso di usare la fotocamera. Puoi darlo dalle impostazioni del browser, oppure scrivere il codice.'
      : 'Impossibile aprire la fotocamera. Scrivi il codice del negozio.')
  }
  let open = true
  const video = h('video', { class: 'scanner-video', playsinline: '', muted: true, 'aria-label': 'Inquadratura della fotocamera' })
  const hint = h('p', { class: 'footer', 'aria-live': 'polite' }, 'Inquadra il QR del negozio.')
  const dlg = h('dialog', { class: 'sheet' },
    sheetPage('Scansiona il QR', textButton('Annulla', () => dlg.close()), video, hint))
  dlg.addEventListener('close', () => { open = false; stream.getTracks().forEach(t => t.stop()); dlg.remove() })
  dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close() })
  document.body.append(dlg)
  dlg.showModal()
  video.srcObject = stream
  video.play().catch(() => {})
  while (open) {
    await new Promise(resolve => setTimeout(resolve, 200))
    let text = null
    try { if (open && video.videoWidth) text = await read(video) } catch {} // a frame that cannot be read: try the next
    if (!open || text == null) continue
    const code = shopCode(text)
    if (code) { dlg.close(); closeSheet(); openShop(code); return }
    hint.textContent = 'Questo QR non è di un negozio BarberBook. Inquadra quello del negozio.'
  }
}

/** Google's "G", unchanged as its branding guidelines require. */
function googleLogo() {
  const NS = 'http://www.w3.org/2000/svg', svg = document.createElementNS(NS, 'svg')
  svg.setAttribute('viewBox', '0 0 48 48'); svg.setAttribute('aria-hidden', 'true')
  for (const [fill, d] of [
    ['#EA4335', 'M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z'],
    ['#4285F4', 'M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z'],
    ['#FBBC05', 'M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z'],
    ['#34A853', 'M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z'],
  ]) {
    const path = document.createElementNS(NS, 'path')
    path.setAttribute('fill', fill); path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

/** Owners only. Supabase receives the account's email and name; the shops' customers never see them. */
const signInButtons = () => h('div', { class: 'stack' },
  h('button', { type: 'button', class: 'gsi-button', onclick: signInWithGoogle }, googleLogo(), h('span', {}, 'Continua con Google')),
  h('p', { class: 'footnote secondary' }, 'Con Google il server riceve email e nome del tuo account Google.'))

/** Owner: Google. The account only links the owner to their shop. */
function ownerSignInView() {
  return page(h('div', { class: 'bar end' }, accountButton()),
    h('div', { class: 'hero inset' }, icon('store'), h('h1', {}, 'Accesso titolare'),
      h('p', { class: 'secondary' }, 'Accedi per creare o gestire il tuo negozio.'),
      signInButtons(),
      demo && textButton('Entra nella demo', () => { setOwnerSignInRequired(false); render(); enterTab() }, 'secondary-button')))
}

function setupView() {
  let name = ''
  const create = h('button', { type: 'submit', class: 'primary', disabled: true }, 'Crea il negozio')
  // One tap only: a second insert would hit "one shop per owner" while the first is still in flight.
  const submit = async e => {
    e.preventDefault()
    if (!name.trim() || create.disabled) return
    create.disabled = true
    create.textContent = 'Creazione in corso…'
    await createShop(name.trim())
    create.disabled = false
    create.textContent = 'Crea il negozio'
  }
  return page(header('Nuovo negozio', accountButton()),
    h('form', { onsubmit: submit },
      section(null, h('div', { class: 'card' }, 'Crea il tuo negozio. Riceverai un codice e un QR da dare ai clienti: lo inquadrano e prenotano subito da te.')),
      section('Nome del negozio', h('div', { class: 'card' }, h('input', { placeholder: 'Es. Barberia Da Mario', 'aria-label': 'Nome del negozio',
        maxlength: '80', oninput: e => { name = e.target.value; create.disabled = !name.trim() } }))),
      create))
}

/** Account menu items for the current screen. Everyday actions first, account next, the destructive one last.
 *  Customers have no sign-in: they are anonymous. Owners have no "Cambia negozio": an account owns exactly one shop. */
function accountItems() {
  const swap = { label: switchRoleLabel(), glyph: 'swap', run: switchRole }
  if (S.role !== 'owner') return [
    ...(S.shop ? [{ label: 'Cambia negozio', glyph: 'store', run: leaveShop }] : []), swap,
    { label: 'Elimina i miei dati', glyph: 'trash', danger: true, run: () => removeAccount(false) }]
  if (!S.signedIn || S.ownerSignInRequired) return [swap] // owner sign-in
  return [swap, { label: "Esci dall'account", glyph: 'logout', run: signOut },
    { label: S.shop ? 'Elimina account e negozio' : 'Elimina account', glyph: 'trash', danger: true, run: () => removeAccount(true) }]
}

async function removeAccount(isOwner) {
  const ownsShop = isOwner && !!S.shop
  const account = api.user()?.id
  if (await confirmBox(ownsShop ? 'Eliminare account e negozio?' : isOwner ? "Eliminare l'account?" : 'Eliminare i tuoi dati?',
    ownsShop ? 'Vengono cancellati il negozio, operatori, servizi e tutte le prenotazioni dei clienti. Non si può annullare.'
      : isOwner ? 'Il tuo account viene cancellato. Non si può annullare.'
      : 'Vengono cancellate le tue prenotazioni e i negozi salvati in questo browser. I negozi e le prenotazioni degli altri non vengono toccati. Non si può annullare.',
    ownsShop ? 'Elimina tutto' : 'Elimina') && await deleteAccount(isOwner, ownsShop, account)) setRole('')
}

/** Theme choice inside the menu: applies at once and keeps the menu open. */
const themeRow = () => h('div', { class: 'menu-theme' }, icon('theme'),
  h('div', { class: 'segments', role: 'group', 'aria-label': 'Tema' }, THEMES.map(([value, label]) =>
    h('button', { type: 'button', 'aria-pressed': String(currentTheme() === value), onclick: e => {
      THEME.set(value || null); applyTheme()
      for (const b of e.currentTarget.parentElement.children) b.setAttribute('aria-pressed', String(b === e.currentTarget))
    } }, label))))

/** Account menu, top right of every screen for customers and owners alike: an icon that drops a list (native popover:
 *  closes on a tap outside or Esc). Only one per screen, so a fixed id is enough. */
function accountButton() {
  const items = accountItems()
  const menu = h('div', { id: 'account-menu', popover: '', class: 'menu' })
  const button = h('button', { type: 'button', class: 'menu-button', popovertarget: 'account-menu', 'aria-label': 'Account e tema' }, icon('person'))
  const item = i => h('button', { type: 'button', class: i.danger ? 'menu-item danger' : 'menu-item',
    onclick: () => { menu.hidePopover(); i.run() } }, icon(i.glyph), i.label)
  menu.append(...items.filter(i => !i.danger).map(item), item({ label: 'Privacy', glyph: 'shield', run: () => location.assign('privacy.html') }), themeRow(),
    ...items.filter(i => i.danger).map(item))
  menu.addEventListener('beforetoggle', e => {
    const open = e.newState === 'open'
    button.classList.toggle('open', open)
    if (!open) return
    // Below the icon, right edges aligned; absolute in the top layer = page coordinates, so it scrolls with the page.
    const r = button.getBoundingClientRect()
    menu.style.top = `${r.bottom + scrollY + 6}px`
    menu.style.right = `${document.documentElement.clientWidth - r.right}px`
  })
  return [button, menu]
}

// MARK: Booking form (customers book for themselves, the owner for a walk-in or a phone call)

function newForm(isOwner) {
  const account = api.user()?.id
  return { isOwner, account, shopID: S.shop.id, serviceID: S.services[0]?.id, staffID: S.staff[0]?.id,
    day: startOfDay(new Date()), slots: [], slot: null, slotsFor: null, loadingSlots: false,
    name: isOwner ? '' : NAME.get() ?? '', saving: false, request: 0, pending: restoreBookingRequest(account) }
}

function availability(f) {
  const service = S.services.find(s => s.id === f.serviceID)
  if (f.shopID !== S.shop?.id || !service || !S.staff.some(s => s.id === f.staffID)) return null
  const key = JSON.stringify([f.shopID, f.staffID, service.id, service.minutes, dayValue(f.day), S.shop.week])
  return { service, key }
}

function bookView() { return page(header(S.shop.name, accountButton()), bookingForm(S.form ??= newForm(false), render)) }

function bookingForm(f, rerender) {
  if (f.pending) return section('Prenotazione da verificare', h('div', { class: 'card' },
    h('p', {}, `${f.pending.service_name} · ${fullDate(new Date(f.pending.starts_at))}`),
    h('button', { type: 'button', class: 'primary', disabled: f.saving, onclick: () => confirmBooking(f, rerender) },
      f.saving ? 'Verifica in corso…' : 'Verifica e riprova')))
  if (!S.services.length || !S.staff.length) return section(null, h('div', { class: 'card' }, 'Il negozio non ha ancora pubblicato servizi e operatori. Riprova più tardi.'))
  const change = patch => {
    if (f.pending || f.saving) return
    Object.assign(f, patch, { slots: [], slot: null, slotsFor: null })
    loadSlots(f, rerender)
  }
  const slots = availability(f)?.key === f.slotsFor ? f.slots : []
  const row = (label, control) => h('label', { class: 'row' }, h('span', {}, label), control)
  const book = h('button', { type: 'button', class: f.saving ? 'primary pressed' : 'primary', disabled: !f.name.trim() || f.saving, onclick: () => confirmBooking(f, rerender) },
    f.saving ? 'Prenotazione in corso…' : f.slot && ['Prenota ', h('span', { 'aria-hidden': 'true' }, '→')])
  return h('div', { class: 'booking' },
    section('Appuntamento', h('div', { class: 'card rows' },
      row('Servizio', h('select', { value: f.serviceID, onchange: e => change({ serviceID: e.target.value }) },
        S.services.map(s => h('option', { value: s.id }, `${s.name} · ${s.minutes} min · ${formatPrice(s.price_cents)}`)))),
      S.staff.length > 1 && row('Operatore', h('select', { value: f.staffID, onchange: e => change({ staffID: e.target.value }) },
        S.staff.map(s => h('option', { value: s.id }, s.name)))),
      row('Giorno', h('input', { type: 'date', required: true, min: dayValue(new Date()), value: dayValue(f.day),
        onchange: e => e.target.value && change({ day: parseDay(e.target.value) }) })))),
    // The name has its own card and title, so it is clear the customer must type it.
    section(f.isOwner ? 'Cliente' : 'Il tuo nome', h('div', { class: 'card' }, h('input', {
      placeholder: f.isOwner ? 'Nome del cliente' : 'Scrivi qui il tuo nome', 'aria-label': f.isOwner ? 'Nome del cliente' : 'Il tuo nome',
      autocomplete: f.isOwner ? 'off' : 'name', maxlength: '60', value: f.name,
      oninput: e => { f.name = e.target.value; book.disabled = !f.name.trim() || f.saving } })),
      !f.isOwner && h('p', { class: 'footer' }, "Il nome lo vedete solo tu e il negozio. Il sito non manda promemoria: aggiungi la prenotazione al calendario.")),
    section('Orari liberi', h('div', { class: 'card slots' }, slots.length
      ? h('div', { class: 'slot-grid' }, slots.map(s => {
          const selected = f.slot?.getTime() === s.getTime()
          return h('button', { type: 'button', class: selected ? 'slot selected' : 'slot', 'aria-pressed': String(selected),
            onclick: () => { f.slot = s; rerender() } }, time(s))
        }))
      : h('p', { class: 'secondary', 'aria-live': 'polite' },
          f.loadingSlots ? 'Caricamento orari…' : 'Nessun orario libero in questo giorno.'))),
    slots.includes(f.slot) && h('div', { class: 'bookbar' }, book))
}

/** `quiet`: background refresh (back to the page), no alert: a network not yet awake would raise a false one. */
async function loadSlots(f, rerender, quiet = false) {
  const request = ++f.request
  const today = startOfDay(new Date())
  if (f.day < today) f.day = today
  const selection = availability(f)
  f.loadingSlots = !!selection
  if (!selection || selection.key !== f.slotsFor) {
    Object.assign(f, { slots: [], slot: null, slotsFor: null })
    rerender()
  }
  if (!selection) return

  const intervals = await busy(f.staffID, f.day, quiet)
  if (request !== f.request || selection.key !== availability(f)?.key) return
  f.loadingSlots = false
  f.slots = intervals ? freeStarts(f.day, S.shop.week, selection.service.minutes, intervals, new Date()) : []
  f.slotsFor = selection.key
  if (f.slot) f.slot = f.slots.find(s => s.getTime() === f.slot.getTime()) ?? null
  rerender()
}

/** Hours, staff and services from the server, then the free times. Keeps the choices that still exist. */
async function refreshForm(f, rerender, quiet = false) {
  await refreshShop(quiet)
  if (f.shopID !== S.shop?.id) return
  if (!S.services.some(s => s.id === f.serviceID)) f.serviceID = S.services[0]?.id
  if (!S.staff.some(s => s.id === f.staffID)) f.staffID = S.staff[0]?.id
  await loadSlots(f, rerender, quiet)
}

function clearBookingRequest(f, request) {
  if (!demo && restoreBookingRequest(f.account)?.id === request.id) bookingRequestStorage(f.account).set(null)
  f.pending = null
}

async function confirmBooking(f, rerender) {
  if (f.saving || f.shopID !== S.shop?.id) return
  if (!demo && (!f.account || f.account !== api.user()?.id)) {
    showAlert('Attenzione', 'La sessione è cambiata. Riapri la schermata per accedere con l’account corretto.')
    return
  }
  if (!f.pending) {
    const selection = availability(f)
    if (!selection || selection.key !== f.slotsFor || !f.slots.includes(f.slot) ||
      f.slot <= new Date() || !f.name.trim()) return
    f.pending = makeBooking(f, selection.service)
    if (!demo) bookingRequestStorage(f.account).set(JSON.stringify(f.pending))
  }
  const request = f.pending, ownerSheet = sheet
  f.saving = true
  rerender()
  let booking
  try {
    booking = await book(request, f.account, f.isOwner)
  } catch (e) {
    f.saving = false
    if (e instanceof api.Failure && e.status >= 400 && e.status < 500 &&
      ![401, 408, 425, 429].includes(e.status) && !['40001', '40P01', 'booking_account_changed', api.SESSION_EXPIRED].includes(e.code)) {
      clearBookingRequest(f, request)
      handle(e)
      return refreshForm(f, rerender, true)
    }
    rerender()
    if (e?.status === 401 || e?.code === 'booking_account_changed') handle(e)
    return
  }
  f.saving = false
  clearBookingRequest(f, request)
  if (f.shopID !== S.shop?.id || f.isOwner && ownerSheet !== sheet ||
      !demo && f.account !== api.user()?.id) return
  if (!f.isOwner) NAME.set(request.customer_name)
  loadSlots(f, rerender)
  const member = S.staff.find(s => s.id === booking.staff_id)
  const service = booking.service_name + (member ? ` con ${member.name}` : '')
  await showAlert('Prenotazione confermata', [
    !f.isOwner && h('strong', { class: 'alert-warning' }, 'Aggiungila al calendario: il sito non ti manda promemoria.'),
    `${service}, ${fullDate(booking.starts_at)}.`],
    f.isOwner ? [{ label: 'OK' }] : [{ label: 'Aggiungi al calendario', action: () => addToCalendar(booking) }, { label: 'OK' }])
  if (f.isOwner && ownerSheet === sheet) closeSheet()
}

// MARK: Booking cards

/** A booking at a glance: day, time, name, service and price. Actions from ⋯; `extra`: more destructive ones {label, run}. */
function bookingCard(b, { showShop, cancelTitle, onCancel, calendar = false, extra = [] }) {
  const price = bookingPrice(b)
  const actions = async () => {
    const choice = await showAlert(null, null, [calendar && { label: 'Aggiungi al calendario', action: () => addToCalendar(b) },
      { label: cancelTitle, value: 'cancel', destructive: true },
      ...extra.filter(Boolean).map(x => ({ label: x.label, value: x, destructive: true })), { label: 'Chiudi', cancel: true }])
    if (choice === 'cancel') onCancel(b)
    else choice?.run?.()
  }
  return h('article', { class: 'card booking-card' },
    h('div', { class: 'split' }, h('span', { class: 'accent strong' }, longDay(b.starts_at)),
      h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Azioni', onclick: actions }, icon('more'))),
    h('div', { class: 'big' }, `${time(b.starts_at)} – ${time(b.ends_at)}`),
    h('div', { class: 'strong' }, b.customer_name),
    h('div', { class: 'split' }, h('span', {}, b.service_name), price && h('span', { class: 'strong' }, price)),
    h('div', { class: 'secondary small' }, [`con ${b.staff?.name ?? staffName(b.staff_id)}`, showShop && b.shops?.name].filter(Boolean).join(' · ')))
}

/** Customer: future bookings in every shop as cards, cancel from the card. */
function mineView() {
  return page(header('Le mie prenotazioni', accountButton()), S.mine.length
    ? h('div', { class: 'card-grid' }, S.mine.map(b => bookingCard(b, { showShop: true, cancelTitle: 'Disdici', calendar: true, onCancel: cancelMine })))
    : h('p', { class: 'empty secondary' }, 'Nessuna prenotazione futura.'))
}

async function reloadMine() { const list = await myBookings(); if (list) { S.mine = list; render() } }

async function cancelMine(b) {
  const yes = await showAlert('Disdire la prenotazione?', `${b.service_name}, ${shortDate(b.starts_at)}`,
    [{ label: 'Disdici', value: true, destructive: true }, { label: 'No', value: false, cancel: true }])
  if (yes && await cancel(b)) reloadMine()
}

// MARK: Owner agenda

/** Five days at a glance. Each appointment shows only that the slot is taken and the service; tap it for the
 *  customer's name, price and cancel. Wide screens: one column per day. Phones: a five-day strip with counts,
 *  then the days one below the other. Both are in the page; CSS shows one. */
function agendaView() {
  const { start, bookings } = S.agenda
  const days = Array.from({ length: SPAN }, (_, i) => addDays(start, i))
  const on = day => bookings.filter(b => sameDay(b.starts_at, day))
  const today = new Date()
  const title = (day, compact) => {
    const count = on(day).length
    return h('div', { class: 'day-title' },
      h('h3', { class: sameDay(day, today) ? 'accent' : null },
        compact ? dayText(day, { weekday: 'long', day: 'numeric' }) : longDay(day)),
      h('span', { class: 'caption secondary' }, count === 0 ? 'Nessun appuntamento' : plural(count)))
  }
  const slots = day => {
    const list = on(day)
    return [!list.length && h('p', { class: 'secondary small' }, 'Libero'), list.map(b =>
      h('button', { type: 'button', class: 'agenda-slot', title: 'Mostra cliente, prezzo e annullamento', onclick: () => openDetail(b) },
        h('span', { class: 'strong small mono' }, `${time(b.starts_at)} – ${time(b.ends_at)}`),
        h('span', { class: 'secondary small' }, b.service_name)))]
  }
  return page(
    header('Agenda',
      h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Nuovo appuntamento', onclick: newAppointment }, icon('plus')),
      accountButton()),
    h('div', { class: 'card period' },
      h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Giorni precedenti', onclick: () => moveAgenda(addDays(start, -SPAN)) }, icon('left')),
      h('input', { type: 'date', 'aria-label': 'Dal', value: dayValue(start), onchange: e => e.target.value && moveAgenda(parseDay(e.target.value)) }),
      h('span', { class: 'secondary' }, `– ${dayText(days.at(-1), { day: 'numeric', month: 'short' })}`),
      h('button', { type: 'button', class: 'icon-button', 'aria-label': 'Giorni successivi', onclick: () => moveAgenda(addDays(start, SPAN)) }, icon('right')),
      h('span', { class: 'spacer' }),
      !sameDay(start, today) && textButton('Oggi', () => moveAgenda(startOfDay(new Date())))),
    h('div', { class: 'agenda-columns' }, days.map(day => h('section', { class: 'card day' }, title(day, true), slots(day)))),
    h('div', { class: 'agenda-narrow' },
      h('div', { class: 'overview' }, days.map(day => {
        const count = on(day).length
        return h('button', { type: 'button', class: sameDay(day, today) ? 'overview-day today' : 'overview-day',
          'aria-label': `${longDay(day)}, ${plural(count)}`,
          onclick: () => document.getElementById(`day-${dayValue(day)}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }) },
          h('span', { class: 'caption upper' }, dayText(day, { weekday: 'short' })),
          h('span', { class: 'num' }, rome(day).day),
          h('span', { class: count ? 'caption strong accent' : 'caption secondary' }, count || '–'))
      })),
      days.map(day => h('section', { class: 'card day', id: `day-${dayValue(day)}` }, title(day, false), slots(day)))))
}

function moveAgenda(start) { S.agenda.start = start; render(); reloadAgenda() }

async function reloadAgenda(quiet = false) {
  const start = S.agenda.start
  const list = await agendaBookings(start, SPAN, quiet)
  if (list && start === S.agenda.start) { S.agenda.bookings = list; render() }
}

const agendaVisible = () => S.phase === 'ready' && S.role === 'owner' && S.signedIn && !S.ownerSignInRequired && S.shop
  && S.tab.owner === 'agenda'

function newAppointment() {
  const f = newForm(true)
  openSheet(() => sheetPage('Nuovo appuntamento', closeButton(), bookingForm(f, renderSheet)), () => reloadAgenda())
  loadSlots(f, renderSheet)
}

/** One appointment in full (customer, service, price, staff), with cancel. A customer's booking (not a walk-in) also
 *  offers to cancel all their upcoming bookings and to block them: the remedy for someone filling the agenda. */
function openDetail(b) {
  const customer = b.customer_id && !S.blocked.some(x => x.customer_id === b.customer_id)
  openSheet(() => sheetPage('Appuntamento', closeButton(), bookingCard(b, { showShop: false, cancelTitle: 'Annulla appuntamento',
    extra: b.customer_id && [{ label: `Annulla tutte le prenotazioni di ${b.customer_name}`, run: () => cancelAllOf(b) },
      customer && { label: `Blocca ${b.customer_name}`, run: () => blockCustomer(b) }],
    onCancel: async () => {
      if (await confirmBox("Annullare l'appuntamento?", `${b.customer_name}, ${shortDate(b.starts_at)}`, 'Annulla appuntamento')
        && await cancel(b)) { closeSheet(); reloadAgenda() }
    } })))
}

async function cancelAllOf(b) {
  if (!await confirmBox(`Annullare le prenotazioni di ${b.customer_name}?`,
    'Vengono annullate tutte le sue prenotazioni future nel tuo negozio. Non si può annullare.', 'Annulla tutte')) return
  const now = new Date()
  const ok = demo ? (D.bookings = D.bookings.filter(x => !(x.customer_id === b.customer_id && x.ends_at > now)), true)
    : await run(() => api.removeWhere('bookings', [['shop_id', `eq.${S.shop.id}`], ['customer_id', `eq.${b.customer_id}`],
      ['ends_at', `gt.${now.toISOString()}`]]))
  if (ok) { closeSheet(); reloadAgenda() }
}

async function blockCustomer(b) {
  if (!await confirmBox(`Bloccare ${b.customer_name}?`, "Da quel telefono o browser non potrà più prenotare nel tuo negozio. "
    + "Le prenotazioni già fatte restano: puoi annullarle dall'agenda. Lo sblocchi da Negozio → Clienti bloccati.", 'Blocca')) return
  const row = { shop_id: S.shop.id, customer_id: b.customer_id, customer_name: b.customer_name }
  const ok = demo ? (D.blocked.push({ ...row, created_at: new Date().toISOString() }), true)
    : await run(() => api.insert('blocked_customers', row))
  if (ok) { await loadBlocked(); closeSheet(); render() }
}

async function loadBlocked(quiet = false) {
  if (!S.shop) return
  if (demo) { S.blocked = [...D.blocked]; return }
  const work = () => api.select('blocked_customers', [['shop_id', `eq.${S.shop.id}`], ['order', 'created_at']])
  let rows = null
  if (quiet) { try { rows = await work() } catch {} } else rows = await attempt(work)
  if (rows) S.blocked = rows
}

async function unblock(row) {
  if (demo) D.blocked = D.blocked.filter(x => x.customer_id !== row.customer_id)
  else if (!await run(() => api.removeWhere('blocked_customers', [['shop_id', `eq.${row.shop_id}`], ['customer_id', `eq.${row.customer_id}`]]))) return
  await loadBlocked()
  render()
}

// MARK: Owner notifications (Web Push from the send-push Edge Function, see sw.js)

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
/** iPhone and iPad get Web Push only in the site opened from its Home Screen icon (iOS 16.4+), not in a Safari tab. */
const needsHomeScreen = () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone
const base64Bytes = b64 => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - b64.length % 4) % 4)), c => c.charCodeAt(0))

async function pushSubscription() {
  if (!pushSupported()) return null
  const registration = await navigator.serviceWorker.getRegistration()
  return registration ? registration.pushManager.getSubscription() : null
}

async function refreshPushState() {
  S.push = demo ? 'demo' : !VAPID_PUBLIC_KEY ? 'unconfigured' : needsHomeScreen() ? 'homescreen' : !pushSupported() ? 'unsupported'
    : Notification.permission === 'denied' ? 'denied' : await pushSubscription().catch(() => null) ? 'on' : 'off'
}

async function enablePush() {
  if (await Notification.requestPermission() === 'granted') await run(async () => {
    const registration = await navigator.serviceWorker.register('sw.js')
    await navigator.serviceWorker.ready
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64Bytes(VAPID_PUBLIC_KEY) })
    await api.rpc('register_device', { p_token: JSON.stringify(subscription), p_platform: 'web' })
  })
  await refreshPushState()
  render()
}

/** `quiet`: on sign-out and account deletion, best effort. */
async function disablePush(quiet = false) {
  const subscription = await pushSubscription().catch(() => null)
  if (!subscription) return
  const work = async () => {
    try { await api.rpc('unregister_device', { p_token: JSON.stringify(subscription) }) }
    finally { await subscription.unsubscribe() }
  }
  if (quiet) { try { await work() } catch {} } else await run(work)
  await refreshPushState()
  render()
}

const PUSH_TEXT = {
  demo: 'Nella demo le notifiche non sono disponibili.',
  unconfigured: 'Le notifiche non sono ancora attive sul server.',
  homescreen: "Su iPhone le notifiche arrivano solo dall'icona: tocca Condividi → Aggiungi alla schermata Home, apri BarberBook da lì e attivale qui.",
  unsupported: 'Questo browser non supporta le notifiche.',
  denied: 'Le notifiche sono bloccate per questo sito: riattivale nelle impostazioni del browser.',
  off: 'Ricevi un avviso a ogni nuova prenotazione e a ogni disdetta.',
  on: 'Attive su questo dispositivo: un avviso a ogni nuova prenotazione e a ogni disdetta.',
}

const SUMMARY = [['', 'Nessun riepilogo'], ['today', 'La mattina, per la giornata'], ['tomorrow', 'La sera, per il giorno dopo']]
/** Default times when the summary is switched on: 08:00 for the morning one, 20:00 for the evening one. */
const SUMMARY_DEFAULT = { today: 8 * 60, tomorrow: 20 * 60 }

async function saveSummary(patch) {
  const updated = { ...S.shop, ...patch }
  if (demo) { D.shop = updated; S.shop = updated }
  else if (await run(() => api.update('shops', updated.id, patch))) S.shop = updated
  render()
}

function notificationsSection(shop) {
  const times = Array.from({ length: 24 * 4 }, (_, i) => i * 15)
  return section('Notifiche', h('div', { class: 'card rows' },
    h('div', { class: 'row' }, h('span', { class: 'secondary small' }, PUSH_TEXT[S.push] ?? '')),
    S.push === 'off' && h('button', { type: 'button', class: 'row row-link accent', onclick: enablePush }, 'Attiva le notifiche'),
    S.push === 'on' && h('button', { type: 'button', class: 'row row-link danger', onclick: () => disablePush() }, 'Disattiva su questo dispositivo'),
    h('label', { class: 'row' }, h('span', {}, 'Riepilogo'), h('select', { value: shop.summary_day ?? '',
      onchange: e => saveSummary({ summary_day: e.target.value || null, summary_minute: SUMMARY_DEFAULT[e.target.value] ?? shop.summary_minute ?? 1200 }) },
      SUMMARY.map(([value, label]) => h('option', { value }, label)))),
    shop.summary_day && h('label', { class: 'row' }, h('span', {}, 'Alle'), h('select', { value: String(shop.summary_minute ?? 1200),
      onchange: e => saveSummary({ summary_minute: Number(e.target.value) }) }, times.map(t => h('option', { value: String(t) }, hhmm(t)))))),
    h('p', { class: 'footer' }, 'Il riepilogo elenca orari e servizi del giorno e arriva sui dispositivi con le notifiche attive.'))
}

// MARK: Owner shop settings

let qrCache = { link: '', src: '' }

/** Owner: customer code and QR, opening hours, staff, services. Account actions are in the account menu (icon top right). */
function settingsView() {
  const shop = S.shop
  const link = shopLink(shop.code)
  if (qrCache.link !== link) qrCache = { link, src: qrDataURL(link) }
  // The field is cleared only once the server saved the name, so a failure does not lose it.
  const add = h('button', { type: 'button', class: 'link', disabled: !S.newStaff.trim(), onclick: async () => {
    const name = S.newStaff.trim()
    add.disabled = true
    if (await saveStaff({ id: crypto.randomUUID(), shop_id: shop.id, name }) && S.newStaff.trim() === name) { S.newStaff = ''; render() }
  } }, 'Aggiungi')
  return page(header(shop.name, accountButton()),
    section('Codice per i clienti', h('div', { class: 'card qr printable' },
      h('img', { src: qrCache.src, alt: 'Codice QR del negozio', class: 'qr-image', width: '200', height: '200' }),
      h('div', { class: 'code-big' }, shop.code),
      h('p', { class: 'print-only' }, shop.name),
      h('div', { class: 'qr-actions' }, textButton('Condividi il QR', () => shareQR(shop)), textButton('Stampa', () => print()))),
      h('p', { class: 'footer' }, "Mettilo in negozio: i clienti lo inquadrano con la fotocamera del telefono e prenotano dal browser, senza installare nulla. Oppure scrivono il codice nella pagina.")),
    section('Negozio', h('div', { class: 'card rows' }, h('button', { type: 'button', class: 'row row-link', onclick: openHours },
      h('span', {}, 'Nome e orari di apertura'), icon('right')))),
    section('Operatori', h('div', { class: 'card rows' },
      S.staff.map(m => h('div', { class: 'row' }, h('span', {}, m.name),
        h('button', { type: 'button', class: 'link danger', 'aria-label': `Elimina ${m.name}`, onclick: () => removeStaff(m) }, 'Elimina'))),
      h('div', { class: 'row' }, h('input', { placeholder: 'Nuovo operatore', 'aria-label': 'Nuovo operatore', maxlength: '60', value: S.newStaff,
        oninput: e => { S.newStaff = e.target.value; add.disabled = !S.newStaff.trim() },
        onkeydown: e => { if (e.key === 'Enter' && !add.disabled) add.click() } }), add))),
    section('Servizi', h('div', { class: 'card rows' },
      S.services.map(s => h('div', { class: 'row' },
        h('button', { type: 'button', class: 'row-link grow', onclick: () => openService(s) },
          h('span', {}, s.name), h('span', { class: 'secondary' }, `${s.minutes} min · ${formatPrice(s.price_cents)}`)),
        h('button', { type: 'button', class: 'link danger', 'aria-label': `Elimina ${s.name}`, onclick: () => removeService(s) }, 'Elimina'))),
      h('button', { type: 'button', class: 'row row-link accent',
        onclick: () => openService({ id: crypto.randomUUID(), shop_id: shop.id, name: '', minutes: 30, price_cents: 1500 }) }, 'Aggiungi servizio'))),
    notificationsSection(shop),
    S.blocked.length > 0 && section('Clienti bloccati', h('div', { class: 'card rows' },
      S.blocked.map(x => h('div', { class: 'row' }, h('span', {}, x.customer_name),
        h('button', { type: 'button', class: 'link', 'aria-label': `Sblocca ${x.customer_name}`, onclick: () => unblock(x) }, 'Sblocca')))),
      h('p', { class: 'footer' }, 'Non possono prenotare nel tuo negozio dal telefono o browser con cui avevano prenotato.')))
}

/** The system share sheet with the QR image where the browser offers it (phones), a download elsewhere. */
async function shareQR(shop) {
  const bytes = Uint8Array.from(atob(qrCache.src.split(',')[1]), c => c.charCodeAt(0))
  const file = new File([bytes], `QR ${shop.name}.png`, { type: 'image/png' })
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: `QR ${shop.name}` }) } catch {} // closed the share sheet
    return
  }
  const link = h('a', { href: qrCache.src, download: file.name })
  document.body.append(link); link.click(); link.remove()
}

async function removeStaff(member) {
  const count = await upcomingBookings(member.id)
  if (count == null) return
  if (await confirmBox(`Eliminare ${member.name}?`, count === 0 ? 'Non ha appuntamenti in programma.'
    : `Ha ${plural(count)} in programma: verranno annullati e spariranno da "Le mie prenotazioni" dei clienti. Avvisali tu.`,
  count === 0 ? 'Elimina' : `Elimina e annulla ${plural(count)}`)) deleteRow('staff', member.id)
}

async function removeService(service) {
  if (await confirmBox(`Eliminare ${service.name}?`, 'Le prenotazioni già fatte restano valide.', 'Elimina')) deleteRow('services', service.id)
}

function openService(service) {
  const draft = { ...service }
  let price = (service.price_cents / 100).toFixed(2).replace('.', ',')
  const durations = Array.from({ length: 240 / STEP }, (_, i) => (i + 1) * STEP) // the slot grid, as the database requires
  openSheet(() => {
    const save = h('button', { type: 'button', class: 'link strong', onclick: async () => {
      const c = cents(price)
      if (c == null || !draft.name.trim()) return
      if (await saveService({ ...draft, name: draft.name.trim(), price_cents: c })) { closeSheet(); render() }
    } }, 'Salva')
    const check = () => { save.disabled = !draft.name.trim() || cents(price) == null }
    check()
    return sheetPage(service.name || 'Nuovo servizio', [textButton('Annulla', closeSheet), save],
      h('div', { class: 'card rows' },
        h('label', { class: 'row' }, h('span', {}, 'Nome'), h('input', { class: 'end', placeholder: 'es. Taglio', maxlength: '80', value: draft.name,
          oninput: e => { draft.name = e.target.value; check() } })),
        h('label', { class: 'row' }, h('span', {}, 'Durata'), h('select', { value: String(draft.minutes), onchange: e => { draft.minutes = Number(e.target.value) } },
          durations.map(m => h('option', { value: String(m) }, `${m} min`)))),
        h('label', { class: 'row' }, h('span', {}, 'Prezzo (€)'), h('input', { class: 'end', inputmode: 'decimal', placeholder: 'es. 15,00', value: price,
          oninput: e => { price = e.target.value; check() } }))))
  })
}

function openHours() {
  const draft = { ...S.shop, week: S.shop.week.map(d => d && { ...d }) }
  const order = [1, 2, 3, 4, 5, 6, 0] // Monday first, as in Italy. Indexes follow Date.getDay().
  const names = ['Domenica', 'Lunedì', 'Martedì', 'Mercoledì', 'Giovedì', 'Venerdì', 'Sabato']
  const times = Array.from({ length: (23 - 6) * 60 / STEP + 1 }, (_, i) => 6 * 60 + i * STEP)
  const valid = () => draft.name.trim() && draft.week.every(d => !d || d.close > d.open)
  const timeSelect = (value, set) => h('select', { value: String(value), onchange: e => { set(Number(e.target.value)); renderSheet() } },
    times.map(t => h('option', { value: String(t) }, hhmm(t))))
  openSheet(() => {
    const save = h('button', { type: 'button', class: 'link strong', disabled: !valid(), onclick: async () => {
      if (!valid() || !await hoursConfirmed(draft.week)) return
      if (await saveShop({ ...draft, name: draft.name.trim() })) { closeSheet(); render() }
    } }, 'Salva')
    return sheetPage('Orari', [textButton('Annulla', closeSheet), save],
      section('Nome', h('div', { class: 'card' }, h('input', { 'aria-label': 'Nome del negozio', maxlength: '80', value: draft.name,
        oninput: e => { draft.name = e.target.value; save.disabled = !valid() } }))),
      order.map(i => {
        const d = draft.week[i]
        return section(null, h('div', { class: 'card rows' },
          h('label', { class: 'row' }, h('span', {}, names[i]), h('input', { type: 'checkbox', role: 'switch', class: 'switch', checked: !!d,
            onchange: e => { draft.week[i] = e.target.checked ? { open: 9 * 60, close: 19 * 60 } : null; renderSheet() } })),
          d && h('label', { class: 'row' }, h('span', {}, 'Apertura'), timeSelect(d.open, v => { d.open = v })),
          d && h('label', { class: 'row' }, h('span', {}, 'Chiusura'), timeSelect(d.close, v => { d.close = v })),
          d && d.close <= d.open && h('p', { class: 'row danger' }, "La chiusura deve essere dopo l'apertura.")))
      }))
  })
}

/** Asks first when new hours leave upcoming bookings outside; those already outside the old hours are not listed
 *  again. Bookings stay: the owner warns the customers or cancels from the agenda. false: do not save. */
async function hoursConfirmed(week) {
  const now = new Date()
  const upcoming = await agendaBookings(startOfDay(now), 366)
  if (!upcoming) return false
  const left = upcoming.filter(b => b.ends_at > now && isOutside(b.starts_at, b.ends_at, week)
    && !isOutside(b.starts_at, b.ends_at, S.shop.week))
  if (left.length === 0) return true
  const lines = left.slice(0, 5).map(b => `${shortDate(b.starts_at)} · ${b.service_name} · ${b.customer_name}`)
  if (left.length > 5) lines.push(`e altri ${left.length - 5}`)
  return showAlert(left.length === 1 ? '1 appuntamento resta fuori orario' : `${left.length} appuntamenti restano fuori orario`,
    `${lines.join('\n')}\n\nRestano in agenda: avvisa tu i clienti, o disdici dall'agenda.`,
    [{ label: 'Salva comunque', value: true }, { label: 'Annulla', value: false, cancel: true }])
}

// MARK: Demo

/** In-memory shop for demo mode: code BARBA2, 2 staff, 3 services, sample bookings in the next days. */
function demoData() {
  const shop = { id: 'demo-shop', code: 'BARBA2', name: 'Barberia Demo', week: defaultWeek() }
  const staff = ['Luca', 'Marco'].map(name => ({ id: `demo-${name}`, shop_id: shop.id, name }))
  const services = [['Barba', 30, 1000], ['Taglio', 30, 1500], ['Taglio e barba', 60, 2300]]
    .map(([name, minutes, price_cents]) => ({ id: `demo-${name}`, shop_id: shop.id, name, minutes, price_cents }))
  // (days from today, hour, minute, staff index, service index, customer)
  const samples = [[0, 18, 30, 0, 1, 'Cliente al banco'], [1, 9, 30, 1, 0, 'Giulia'], [1, 11, 0, 0, 1, 'Paolo'],
    [1, 16, 0, 0, 2, 'Marco R.'], [2, 10, 0, 1, 1, 'Sara'], [4, 15, 30, 0, 2, 'Luigi']]
  const today = startOfDay(new Date())
  const bookings = samples.map(([day, hour, minute, who, what, name]) => {
    const d = rome(addDays(today, day)), start = romeDate(d.year, d.month, d.day, hour, minute)
    return { id: crypto.randomUUID(), shop_id: shop.id, staff_id: staff[who].id, service_name: services[what].name, customer_name: name,
      customer_id: day === 0 ? null : `demo-${name}`, // the first is a walk-in
      starts_at: start, ends_at: new Date(start.getTime() + services[what].minutes * 60000), staff: { name: staff[who].name }, shops: { name: shop.name } }
  })
  // Appointments made by the owner (samples, walk-ins), kept out of the customer's "Le mie prenotazioni".
  return { shop, staff, services, bookings, ownerBookings: new Set(bookings.map(b => b.id)), blocked: [] }
}

// MARK: Start

// New customer bookings show up by themselves while the agenda is on screen, and on return to the page.
// ponytail: polling every 2 minutes; Supabase Realtime or Web Push if owners need instant alerts.
setInterval(() => { if (agendaVisible() && document.visibilityState === 'visible') reloadAgenda(true) }, 120000)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  if (agendaVisible()) reloadAgenda(true)
  if (S.phase === 'ready' && S.role === 'customer' && S.tab.customer === 'book' && S.form) refreshForm(S.form, render, true)
})

async function boot() {
  const params = new URLSearchParams(location.search)
  try {
    if (!demo && await api.finishGoogle() && S.role === 'owner') setOwnerSignInRequired(false)
  } catch (e) { handle(e) }
  // QR code scanned with the phone camera: ?shop=<CODE>. Always the customer side, with its own anonymous account:
  // an owner signed in on this browser stays signed in, in the owner side.
  const code = params.get('shop')
  if (code != null) {
    S.role = 'customer'
    ROLE.set('customer')
    api.useRole('customer')
    const valid = normalizeCode(code)
    if (valid) SHOP_CODE.set(valid)
    else showAlert('Attenzione', 'Codice non valido.')
  }
  if (location.search) history.replaceState(null, '', location.pathname)
  load()
}

boot()
