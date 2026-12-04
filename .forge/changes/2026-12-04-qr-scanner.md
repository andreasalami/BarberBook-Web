# 2026-12-04: pulsante per inquadrare il QR del negozio dalla pagina

## Obiettivo

Il cliente può aprire un negozio inquadrando il QR dalla pagina stessa, oltre che scrivendo il codice o usando la fotocamera del telefono. Sviluppato sul ramo `feat/qr-scanner` (da `fix/secure-web-push`, PR #13). Pubblicato il 04/12/2026 su `main` da solo, con il ramo `feat/qr-scanner-main` (PR #14), per provarlo subito: le correzioni di `fix/secure-web-push` (PR #12) richiedono migrazioni non ancora applicate e restano in attesa.

## Decisioni di Andrea

- Un solo QR: quello del sito (`…/BarberBook-Web/?shop=CODICE`). Si parte solo con il sito; l'app iPhone uscirà quando ci saranno clienti paganti che coprono Apple Developer Program e Supabase Pro. I passi per l'app sono nel profilo di `../BarberBook`.
- Pulsante accanto al campo codice, ovunque (prima visita e foglio "Nuovo negozio").
- Dove il browser non legge i QR da solo (Safari), il pulsante apre comunque la fotocamera nella pagina: per questo jsQR.

## Cosa è stato fatto e perché

- `logic.js`: `normalizeCode` spostata qui da `app.js` (ora la usano anche i controlli) e nuova `shopCode(text)`. Dal testo del QR prende solo il codice: `?shop=` di un link `http(s)`, `barberbook://shop/CODICE` (i QR della vecchia app) o il codice da solo. Tutto il resto dà `null`: il link non viene mai aperto, quindi un QR malevolo non può portare il cliente altrove.
- `app.js`:
  - `codeForm()`: pulsante con icona QR dentro il riquadro del codice, solo se esiste `getUserMedia` (HTTPS). Il segnaposto ora è "Codice negozio": quello lungo veniva tagliato accanto al pulsante a 375 px. Il nome accessibile resta "Codice del negozio".
  - `qrReader()`: `BarcodeDetector` se il browser lo ha, altrimenti carica `vendor/jsQR.js` con un `<script>` (la CSP `script-src 'self'` lo ammette) e legge da un `<canvas>` ridotto a 640 px di larghezza.
  - `scanQR()`: un lettore alla volta (un secondo tocco mentre jsQR o la fotocamera partono aprirebbe un secondo flusso video). `scan()`: un `<dialog>` proprio sopra l'eventuale foglio "Nuovo negozio", invece di `openSheet()`, che avrebbe chiuso quel foglio. Lettura ogni 200 ms; un QR estraneo lascia il lettore aperto con un avviso invece di aprire una finestra. Alla chiusura, in qualunque modo (Annulla, Esc, tocco fuori, lettura riuscita), l'evento `close` spegne la fotocamera.
- `style.css`: `.code-row` e `.scanner-video`.
- `vendor/`: jsQR 1.4.0 non modificato, con la licenza. Provenienza: registro npm, integrità `sha512-dxLob7q6…HzU/A==`, nessuno script di installazione, nessuna dipendenza. Controllato: nessun accesso a rete, DOM, `eval` o archivi.
- `checks/checks.mjs`: casi di `shopCode` e lettura con jsQR (in `node:vm`) dei QR generati da `qr.js`.
- `privacy.html` e README: uso della fotocamera (solo nella pagina, nulla registrato o inviato).

## Scelte e alternative

- jsQR invece di ZXing WebAssembly: più piccolo da controllare e senza `wasm-unsafe-eval` nella CSP; più lento, ma un QR stampato si legge comunque.
- Niente pagina "apri nell'app o nel sito": il sito non sa se l'app è installata. Quando l'app uscirà, saranno i link universali di iOS a scegliere, con lo stesso QR.
- File jsQR non minimizzato (257 KB): si confronta con il pacchetto pubblicato tramite SHA-256, e lo scarica solo chi usa il pulsante su Safari.

## Verifica

Vedi README → "Verifica del pulsante QR (04/12/2026)". Non verificato con una fotocamera vera.
