# BarberBook Web

Copia web, **a costo zero**, dell'app iPhone [BarberBook](../BarberBook/README.md): stesse schermate, stesse regole, stesso backend. Si apre da qualsiasi browser (iPhone, Android, computer) e si può aggiungere alla schermata Home come un'app.

- **Cliente**: inquadra il QR del negozio con la fotocamera del telefono (si apre direttamente la pagina del negozio, che entra nella lista "I tuoi negozi"), oppure lo inquadra dalla pagina stessa con il pulsante QR accanto al codice, oppure scrive il codice di 6 caratteri. Con più negozi sceglie dalla lista. Sceglie servizio, operatore e giorno, vede solo gli orari liberi, prenota, aggiunge l'appuntamento al calendario con un promemoria un'ora prima, può disdire. Nessun account e nessun accesso: un identificativo anonimo e il nome che scrive.
- **Titolare**: accede con Google, crea il negozio e riceve codice e QR da condividere o stampare. Gestisce l'agenda dei prossimi 5 giorni (su schermo largo una colonna per giorno; su telefono la striscia dei 5 giorni e poi i giorni uno sotto l'altro), gli appuntamenti al banco o al telefono, orari di apertura, operatori e servizi. Riceve una notifica a ogni prenotazione e disdetta e, se lo sceglie, un riepilogo giornaliero (la mattina per la giornata o la sera per il giorno dopo, all'ora che vuole). Da un appuntamento può annullare tutte le prenotazioni di quel cliente o bloccarlo. Può eliminare account e negozio.
- **Un account, un ruolo** (dal 20/11/2026): cliente e titolare sono due account diversi anche sullo stesso browser, ognuno con la sua sessione. Un account titolare non prenota come cliente; "Elimina i miei dati" cancella solo il cliente e le sue prenotazioni, mai un negozio.

## Costo: zero

| Pezzo | Servizio | Costo |
|---|---|---|
| Pagine (HTML, CSS, JavaScript) | GitHub Pages, repository pubblico | Gratis |
| Database, accessi, regole | Supabase, piano Free (stesso progetto dell'app iPhone) | Gratis |
| Accesso Google | Google Auth Platform (client OAuth già creato) | Gratis |
| Dominio | `andreasalami.github.io/BarberBook-Web/` | Gratis |
| Librerie | Una sola, copiata nel sito: jsQR per leggere i QR su Safari (vedi File). Nessuna build | Gratis (Apache-2.0) |

Nessun Apple Developer Program (99 €/anno), nessun App Store, nessun piano Pro.

## Differenze rispetto all'app iPhone

Funzioni e dati sono identici: stesse tabelle, stesse regole RLS e trigger lato server, stessi testi, stessa modalità demo. L'aspetto invece è proprio del sito dal 19/11/2026 ([ADR 0004](docs/adr/0004-web-own-look.md)).

| App iPhone | Copia web | Perché |
|---|---|---|
| Accedi con Apple o Google | Solo **Google** | Sign in with Apple sul web richiede l'Apple Developer Program (a pagamento) |
| Promemoria locale un'ora prima | **"Aggiungi al calendario"**: file `.ics` con avviso un'ora prima (alla conferma e dal menu ⋯ della prenotazione) | Il browser non può programmare una notifica a pagina chiusa; il calendario del telefono sì |
| QR `barberbook://shop/CODICE` (serve l'app installata) | QR `https://…/BarberBook-Web/?shop=CODICE` | Lo apre qualsiasi fotocamera, senza installare nulla |
| Sessione nel Keychain | Sessione nel `localStorage` del browser (token e id utente, nient'altro) | È l'archivio disponibile sul web; vedi Sicurezza |
| Eliminazione operatore/servizio con swipe | Pulsante "Elimina" con conferma | Sul web non c'è lo swipe; la conferma evita i clic sbagliati |
| Aspetto iOS (colori di sistema, blu Apple) | Stile "streetwear": linee nere spesse, angoli retti, titoli Oswald maiuscoli, blu notte e rosso barbiere dell'icona | Scelta di Andrea: il sito deve sembrare una barberia, non un'app di impostazioni |
| Menu Account come foglio di azioni | Icona in alto a destra con menu a tendina, uguale in ogni schermata, con la scelta del tema (Auto, Chiaro, Scuro) | Il tema manuale è richiesto sul web; il menu unico sostituisce tre varianti |
| Demo con `-demo YES` in Xcode | Demo aprendo il sito con `?demo` | Stessi dati: Barberia Demo, codice **BARBA2** |
| Nella demo "Continua con Google" contatta il server vero | Nella demo il pulsante Google mostra solo un avviso | Il sito è pubblico: la demo non deve lasciare utenti anonimi sul server |

## File

| File | Contenuto | Corrisponde a |
|---|---|---|
| `index.html` | Pagina unica, regole di sicurezza (CSP) | — |
| `app.js` | Stato, operazioni e schermate | `Store.swift`, `BarberBookApp.swift`, `BookingViews.swift`, `OwnerViews.swift` |
| `api.js` | Client minimo senza SDK: una sessione per ruolo (cliente anonimo, titolare Google), rinnovo token, chiamate REST, CAPTCHA facoltativo | `Supabase.swift` |
| `sw.js` | Service worker solo per le notifiche del titolare (nessuna cache) | — |
| `logic.js` | Logica pura: orari liberi, prezzi, formati italiani, file calendario; giorni e orari sempre nell'ora di Roma | `Scheduling.swift`, `Service.cents` |
| `qr.js` | Generatore di QR (nessuna libreria) | Core Image |
| `vendor/jsQR.js`, `vendor/jsQR-LICENSE.txt` | Lettore di QR per i browser senza `BarcodeDetector` (Safari): [jsQR](https://github.com/cozmo/jsQR) 1.4.0 dal registro npm, file `dist/jsQR.js` non modificato, SHA-256 `bc40c8a1…5fee0859`, licenza Apache-2.0. Caricato solo quando si tocca il pulsante QR e il browser non ha un lettore proprio | — |
| `config.js` | URL e chiave pubblica del progetto Supabase, chiave pubblica VAPID (notifiche), chiave del sito Turnstile (vuota = spento) | Costanti in `Supabase.swift` |
| `style.css` | Aspetto (colori in variabili, tema chiaro e scuro), layout largo | — |
| `fonts/oswald-500.woff2`, `fonts/OFL.txt` | Font dei titoli copiato nel sito (la CSP blocca i font esterni) e la sua licenza SIL OFL | — |
| `manifest.webmanifest`, `icon-512.png`, `apple-touch-icon.png` | Installazione sulla schermata Home, icona del palo da barbiere | `AppIcon` |
| `checks/checks.mjs` | Self-check di orari, prezzi, file calendario e QR | `Checks/main.swift` |
| `checks/qr-decode.swift` | Legge i QR generati con il lettore di macOS | — |
| `supabase/` | Schema, migrazioni e test: copia identica di quelli dell'app | `supabase/` |

## Provarla subito

```bash
python3 -m http.server 8787 --bind 127.0.0.1 --directory ~/Desktop/Claude-Code/Projects/BarberBook-Web
```

Poi apri <http://localhost:8787/?demo>. Come cliente usa il codice **BARBA2**; come titolare tocca "Entra nella demo". I dati demo sono in memoria e si azzerano ricaricando la pagina. Il server risponde solo da questo Mac (`127.0.0.1`); si ferma con Ctrl+C.

Senza `?demo` la pagina usa il Supabase vero: <http://localhost:8787/?shop=PROVA2> apre il negozio di prova.

## Controlli

```bash
node checks/checks.mjs /tmp/barberbook-qr.txt
```

```bash
xcrun swift checks/qr-decode.swift /tmp/barberbook-qr.txt
```

Il primo verifica orari liberi (sempre nell'ora di Roma: prova anche con `TZ=America/New_York` davanti), prezzi, file calendario, la struttura dei QR, il codice estratto da un QR letto (`shopCode`) e che `vendor/jsQR.js` legga i QR generati dal sito; il secondo fa leggere i QR (versioni 1, 4 e 10) al lettore di sistema di macOS e confronta il testo. I test del database sono quelli dell'app: `zsh supabase/tests/run-local.sh`.

## Metterla online (GitHub Pages)

1. Crea su GitHub il repository **pubblico** `BarberBook-Web` (Pages è gratis solo per i repository pubblici) e carica questa cartella.
2. Repository → Settings → Pages → *Deploy from a branch* → `main` / `/ (root)` → Save. Dopo un minuto il sito è su `https://andreasalami.github.io/BarberBook-Web/`.
3. **Supabase** → Authentication → URL Configuration → Redirect URLs: aggiungi `https://andreasalami.github.io/BarberBook-Web/` (e `http://localhost:8787/` per le prove locali). È l'indirizzo a cui Supabase rimanda dopo Google; quelli non in elenco vengono rifiutati e l'accesso finisce sul *Site URL*.
4. Nient'altro su Google: il redirect autorizzato resta quello di Supabase (`…supabase.co/auth/v1/callback`).

Il repository pubblico espone solo codice e la chiave pubblica di Supabase, fatta apposta per stare nelle app e nelle pagine web: non dà permessi, decidono le regole RLS. **Mai** mettere la chiave `service_role` / `sb_secret_…` in questi file.

Per usare un progetto Supabase separato (anch'esso gratuito): crealo in UE, esegui `supabase/schema.sql` e `supabase/tests/rls.sql`, configura i provider come descritto nel README dell'app, poi cambia URL e chiave in `config.js` **e** l'indirizzo in `connect-src` dentro `index.html`.

## Sicurezza

- **Content Security Policy** (`index.html`): la pagina esegue solo i propri file, nessuno script inline, e parla solo con Supabase. Unica eccezione: `challenges.cloudflare.com`, caricato solo se il CAPTCHA Turnstile è acceso in `config.js`. Riduce il danno di un eventuale XSS, che è il rischio principale di tenere i token nel `localStorage`.
- Tutto il testo arriva nella pagina come testo (`textContent`), mai come HTML: un nome cliente come `<script>` resta una scritta.
- Una sola libreria di terze parti, jsQR, copiata nel repository a versione fissa (niente CDN, niente npm in produzione): non usa rete né DOM (controllato il 04/12/2026). Nessun analytics: il browser contatta solo GitHub Pages (le pagine) e Supabase (i dati); Google solo per chi sceglie di accedere.
- Le regole che contano sono sul server e sono le stesse dell'app: isolamento tra negozi (RLS), niente doppie prenotazioni (vincolo di esclusione), servizio e orari validi, un ruolo per account, e per ogni cliente in un negozio al massimo 4 prenotazioni future, 2 al giorno, 6 nuove all'ora (disdette comprese), nessuna se bloccato dal negozio.

## Privacy

Stessi dati e stesse regole dell'app iPhone (tabella completa nel [README dell'app](../BarberBook/README.md#privacy)). Differenze:

| Dato | Dove | Conservazione | Cancellazione |
|---|---|---|---|
| Sessioni, una per ruolo (token di accesso e rinnovo, id utente, se anonimo) | `localStorage` di questo browser | Finché non si esce o si eliminano i dati | "Esci dall'account" (titolare), "Elimina i miei dati", o cancellando i dati del sito nel browser |
| Ruolo, lista dei negozi aperti, negozio scelto, ultimo nome usato | `localStorage` di questo browser | Come sopra | "Elimina i miei dati", "Togli" nella lista, o dati del sito |
| Titolare con le notifiche attive: indirizzo di consegna del browser (endpoint e chiavi di cifratura) | Supabase (tabella `devices`) e servizio push del browser (Apple, Google o Mozilla), che vede solo messaggi cifrati | Finché le notifiche restano attive | "Disattiva su questo dispositivo", "Esci dall'account", eliminazione dell'account |
| Verifica PKCE durante l'accesso Google | `sessionStorage` della scheda | Fino al ritorno da Google | Automatica |
| Indirizzo IP e richieste delle pagine | GitHub (hosting) | Secondo le regole di GitHub | — |

GitHub Pages diventa un fornitore in più: serve solo i file statici, non riceve dati delle prenotazioni.

**Fotocamera** (pulsante QR, dal 04/12/2026): il browser chiede il permesso; le immagini restano nella pagina, servono solo a trovare il codice e non vengono salvate né inviate. La fotocamera si spegne appena il QR è letto o si tocca Annulla. Dal QR si prende solo il codice del negozio: un link contenuto nel QR non viene mai aperto.

L'informativa per clienti e titolari è la pagina [`privacy.html`](privacy.html), aperta dal menu account → **Privacy** e collegata alla schermata di consenso di Google. Se cambiano i dati raccolti, aggiornare insieme questa tabella e quella pagina.

## Limiti noti

Oltre a quelli dell'app iPhone (un negozio per titolare, una fascia oraria al giorno, limiti per cliente aggirabili ricreando utenti anonimi finché il CAPTCHA è spento). Orari: dal 20/11/2026 il sito mostra e calcola tutto nell'ora di Roma, come il server, qualunque sia il fuso del dispositivo.

- **Piano gratuito di Supabase**: il progetto va in pausa dopo 7 giorni senza traffico (si riattiva dalla dashboard) e non ha backup. È il prezzo del costo zero.
- **Abuso dell'accesso anonimo**: sul web è facile creare utenti anonimi in serie. Il codice per il CAPTCHA Cloudflare Turnstile è pronto ma spento: vedi "Da attivare" qui sotto.
- **Notifiche su iPhone**: arrivano solo se il titolare aggiunge il sito alla schermata Home e lo apre da lì (iOS 16.4 o successivo); in una scheda di Safari no. Su Android e computer funzionano anche nel browser.
- **Promemoria**: il file `.ics` va aggiunto al calendario a mano; se poi si disdice, l'evento resta nel calendario e va tolto a mano.
- **Accesso con Google dall'icona sulla schermata Home (iPhone)**: iOS può completare l'accesso in Safari invece che nell'icona, e l'accesso non si chiude. In quel caso si accede dalla pagina in Safari. La prenotazione da cliente non ne risente.
- **Cliente**: le prenotazioni sono legate a questo browser. Cambiando browser o cancellando i dati del sito non le vede più (restano valide in negozio).
- Il client OAuth Google è in produzione dal 19/11/2026 (home page e `privacy.html` nel Branding, nessun logo, quindi nessuna verifica Google). Il pulsante segue le linee guida di Google (logo "G" originale, temi chiaro e scuro); il carattere Roboto c'è solo dove il dispositivo lo ha già (Android), altrove si usa quello di sistema per non scaricare font da Google.
- Agenda aggiornata ogni 2 minuti mentre è aperta, e quando si torna sulla pagina.
- **Pulsante QR**: serve HTTPS (o `localhost`); senza, il browser nasconde la fotocamera e il pulsante non compare. Su Safari la lettura usa jsQR, più lenta del lettore nativo di Chrome su Android ma sufficiente con un QR stampato. Non verificato su iPhone e Android veri (vedi Verifica del 04/12/2026).

## Da attivare (passi di Andrea)

1. **Chiavi delle notifiche** (Supabase → Edge Functions → Secrets → Add): `VAPID_PUBLIC_KEY` = il valore in `config.js`; `VAPID_PRIVATE_KEY` = il contenuto del file generato il 20/11/2026 (indicato nella sessione di Claude, poi da cancellare); `VAPID_SUBJECT` = `mailto:` seguito dall'indirizzo di contatto dell'informativa. Senza, la funzione `send-push` si ferma e le notifiche restano in coda.
2. **CAPTCHA (facoltativo)**: account Cloudflare gratuito → Turnstile → nuovo widget per `andreasalami.github.io` → la *site key* va in `TURNSTILE_SITE_KEY` di `config.js`, la *secret key* in Supabase → Authentication → Attack Protection → CAPTCHA (Turnstile). Prima va aggiunta Cloudflare a `privacy.html`. Attenzione: l'app iPhone non manda il CAPTCHA e i suoi clienti non potrebbero più prenotare.
3. **Consigliato**: Supabase → Authentication → Sign In / Providers → *Allow manual linking* **spento**. Il sito e l'app non collegano più account; spento, nessuno può farlo a mano.

## Verifica eseguita (18/11/2026)

- `checks/checks.mjs`: passa. `checks/qr-decode.swift`: i 3 QR vengono letti dal lettore di macOS; il QR mostrato nella pagina viene letto anche dal lettore del browser e porta a `?shop=BARBA2`.
- Demo nel browser integrato, 375 px (telefono) e 1100 px (schermo largo), tema chiaro e scuro: scelta ruolo, codice BARBA2, prenotazione con conferma e sparizione dell'orario, "Le mie", disdetta, menu Account, passaggio a titolare con nuova richiesta di accesso, agenda (striscia e colonne), dettaglio appuntamento, appuntamento al banco, orari con controllo apertura/chiusura, eliminazione operatore con conteggio degli appuntamenti, nuovo servizio con prezzo "12,5". Nessun errore in console, nessuno scorrimento orizzontale.
- Supabase reale, negozio di prova `PROVA2`: apertura dal link del QR, sessione anonima creata (nel browser solo token e id), orari dal server, prenotazione accettata dalle regole del server, file calendario corretto (18:30 ora di Roma = 17:30 UTC, avviso a −1 h), "Le mie" con prezzo e negozio, avvio dell'accesso Google fino alla pagina di Google (provider e collegamento account attivi), "Elimina i miei dati". Controllo SQL in sola lettura: nessuna prenotazione e nessun utente anonimo di prova rimasti.
- **Non verificato**: accesso Google completato e parte titolare sul server reale (richiede il tuo account Google e il redirect configurato su Supabase), pubblicazione su GitHub Pages, file `.ics` aperto su iPhone/Android veri.

## Verifica del nuovo aspetto (19/11/2026)

- `checks/checks.mjs`: passa. `node --check app.js`: passa.
- Demo nel browser integrato, 375 px e 1100 px: prenotazione con pulsante "Prenota →" (rosso, su una riga; pieno e grigio quando manca il nome), conferma, "Le mie", menu da icona in ogni schermata (codice negozio, accesso titolare, agenda, negozio), chiusura con Esc e con un tocco fuori, apertura da tastiera, Passa a Negoziante/Cliente, appuntamento al banco. Tema: Auto segue il sistema, Chiaro e Scuro restano dopo il ricaricamento anche con il sistema nell'altro tema, il colore della barra del browser segue. Nessun errore in console, nessuno scorrimento orizzontale, font Oswald caricato.
- Contrasto WCAG calcolato: bianco su rosso `#d93a3a` 4,55:1; bianco su blu notte 11,1:1; bianco su blu scuro `#2f6bd9` 4,97:1; testi secondari 7,5:1 (chiaro) e 6,9:1 (scuro). Tutti sopra la soglia AA (4,5:1).
- **Non verificato**: Safari su iPhone vero e browser più vecchi del 2024 (il menu usa `popover`, vedi sotto), stampa del QR con il nuovo stile.

## Verifica del pulsante QR (04/12/2026)

- `node checks/checks.mjs` e con `TZ=America/New_York`: passano (estrazione del codice da link del sito, link dell'app e codice da solo; rifiuto di link estranei, `javascript:`, `mailto:`, `barberbook://auth`; jsQR legge i QR del sito).
- Browser integrato, demo, 375 px, tema scuro. Al posto della fotocamera, una tela con un QR generato da `qr.js`:
  - percorso Safari (senza `BarcodeDetector`): `vendor/jsQR.js` caricato solo al tocco e ammesso dalla CSP, QR del sito letto, si apre "Barberia Demo";
  - percorso Chrome (`BarcodeDetector`): un QR di un altro sito lascia il lettore aperto con l'avviso; il QR `barberbook://shop/BARBA2` apre il negozio e lo salva nella lista;
  - dal foglio "Nuovo negozio": Annulla chiude il lettore, il foglio resta aperto, la fotocamera viene spenta (traccia `ended`);
  - fotocamera negata: avviso con le istruzioni, nessun errore in console;
  - tre tocchi rapidi sul pulsante: una sola fotocamera e un solo lettore.
- **Non verificato**: fotocamera vera su iPhone (Safari e icona sulla schermata Home) e su Android. Da provare: aprire il sito pubblicato, toccare il QR, consentire la fotocamera, inquadrare il QR stampato dal titolare; poi negare il permesso e controllare l'avviso.

## Concetti nuovi

**GitHub Pages**: hosting gratuito di file statici direttamente da un repository GitHub.
- **Modello mentale**: ogni push sul branch scelto pubblica i file così come sono; non c'è un server che esegue codice, quindi niente da aggiornare o mettere in sicurezza lato server.
- **Perché qui**: l'app non ha bisogno di un server proprio (la logica protetta è in Supabase); lo usi già per `andreasalami.github.io`.
- **Alternative**: Cloudflare Pages o Netlify (gratuiti, servono account in più), Vercel.
- **Costo e limiti**: gratis per repository pubblici; 1 GB di sito e 100 GB di traffico al mese, ampiamente sufficienti.
- **Disattivazione**: Settings → Pages → *Unpublish*, oppure rendere privato o eliminare il repository.
- **Esercizio**: dopo la pubblicazione, apri Settings → Pages e trova l'indirizzo del sito e lo stato dell'ultima pubblicazione nella scheda *Actions*.

**PWA (Progressive Web App)**: una pagina web con un `manifest.webmanifest` (nome, icona, colori) che il telefono può aggiungere alla schermata Home e aprire a schermo intero, come un'app. Su iPhone: Condividi → *Aggiungi alla schermata Home*. Qui non c'è un *service worker* (funzionamento offline): servirebbe solo a mostrare dati vecchi senza rete.

**Content Security Policy (CSP)**: elenco, dichiarato nella pagina, di cosa il browser può caricare ed eseguire e con chi può parlare. Se qualcuno riuscisse a inserire uno script nella pagina, il browser lo rifiuterebbe. Esercizio: in `index.html` togli `https://mhhajacrybeuqilyqjhe.supabase.co` da `connect-src`, ricarica `?shop=PROVA2` e leggi l'errore nella console del browser; poi rimettilo.

**`localStorage` e `sessionStorage`**: archivi chiave-valore del browser, separati per sito. Il primo resta finché non viene cancellato; il secondo vive solo nella scheda aperta. Non sono cifrati né protetti come il Keychain: per questo la pagina tiene solo i token (che scadono) e usa la CSP.

**OAuth con PKCE nel browser**: come nell'app, ma la pagina lascia il posto a Google e poi Supabase la riapre con `?code=…`. Il `code_verifier` resta nel `sessionStorage` della scheda durante il giro; senza di esso il codice è inutile. Per questo l'indirizzo di ritorno deve essere nella lista dei Redirect URLs di Supabase.

**File `.ics` (iCalendar)**: formato standard di testo per gli eventi, letto da Calendario di Apple, Google Calendar e Outlook. Il blocco `VALARM` con `TRIGGER:-PT1H` è l'avviso un'ora prima.

**Popover nativo (`popover` e `popovertarget`)**: attributi HTML che trasformano un elemento in un pannello a comparsa gestito dal browser.
- **Modello mentale**: il pulsante con `popovertarget="account-menu"` apre e chiude l'elemento con `id="account-menu"` e `popover`. Il browser lo mette sopra tutto (*top layer*), lo chiude con un tocco fuori o con Esc e gestisce la tastiera, senza JavaScript per questi casi.
- **Perché qui**: serviva un menu a tendina sotto l'icona. Prima il menu era un `<dialog>` modale al centro; scriverne uno a mano richiedeva di gestire clic esterni, Esc e focus.
- **Alternative**: `<dialog>` (modale, già usato per gli avvisi), `<details>` (non si chiude da solo con un clic fuori), una libreria di menu (dipendenza in più).
- **Supporto**: Safari 17, Chrome 114, Firefox 125 e successivi (dal 2024). Su browser più vecchi l'icona non apre il menu.
- **Nel codice**: `accountButton()` in `app.js`; l'evento `beforetoggle` colora l'icona e posiziona il menu sotto di essa.
- **Esercizio**: apri il menu, poi nella console del browser scrivi `document.getElementById('account-menu').hidePopover()` e guarda che si chiude come con Esc.

**Tema chiaro/scuro con scelta manuale**: i colori sono variabili CSS (`--bg`, `--ink`, `--cta`…). `@media (prefers-color-scheme: dark)` applica quelli scuri quando il sistema è scuro, salvo che `<html>` abbia `data-theme="light"`; con `data-theme="dark"` si applicano sempre. La scelta resta nel `localStorage` (`barberbook.theme`). Esercizio: scegli "Scuro" dal menu, poi nella console scrivi `localStorage.getItem('barberbook.theme')` e ricarica la pagina.

**Font copiato nel sito (`@font-face`)**: il file `.woff2` sta in `fonts/` e `style.css` lo dichiara con `@font-face`. Così nessuna richiesta parte verso Google Fonts (privacy e CSP intatte). Il file viene dal pacchetto `@fontsource/oswald@5.2.8` (solo caratteri latini, peso 500, 12,7 KB). Se il font non si carica, i titoli usano Avenir Next Condensed, Arial Narrow o il sans-serif di sistema.

**Fotocamera nella pagina (`getUserMedia`) e lettura dei QR (`BarcodeDetector`, jsQR)**:
- **Modello mentale**: `navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })` chiede il permesso e restituisce un flusso video della fotocamera posteriore. Il flusso va in un `<video>`; ogni 200 ms un fotogramma passa al lettore. Chrome su Android ha un lettore nel browser (`BarcodeDetector`); Safari no, quindi il fotogramma viene copiato su un `<canvas>` e jsQR ne cerca il QR nei pixel. Alla fine `track.stop()` spegne la fotocamera (si spegne anche la spia verde).
- **Perché qui**: dalla pagina non si può aprire l'app Fotocamera di iPhone; l'unico modo per "aprire la fotocamera" dal sito è mostrarla nella pagina.
- **Alternative**: solo `BarcodeDetector` (niente su Safari iPhone), una libreria WebAssembly come ZXing (più veloce, più pesante e più difficile da controllare), `<input type="file" capture>` (scatta una foto, poi serve comunque un lettore).
- **jsQR**: JavaScript puro, nessuna dipendenza, licenza Apache-2.0; 1.4.0 è l'ultima versione (progetto fermo dal 2021, ma il formato QR non cambia). File di 257 KB, scaricato solo da chi tocca il pulsante su Safari. Aggiornarlo: `npm pack jsqr@<versione> --ignore-scripts` in una cartella temporanea, controllare il file, copiare `dist/jsQR.js`, aggiornare SHA-256 qui sopra e rilanciare i controlli. Toglierlo: cancellare `vendor/` e il ramo jsQR di `qrReader()` in `app.js`.
- **Errori comuni**: pagina in `http://` (nessuna fotocamera); `<video>` senza `playsinline` su iPhone (si apre a schermo intero); dimenticare `track.stop()` (la fotocamera resta accesa).
- **Esercizio**: sul sito pubblicato, apri il lettore QR, poi in Safari tocca "aA" → Impostazioni sito → Fotocamera → Nega; ricarica, tocca di nuovo il pulsante e leggi l'avviso.
