# Sign in with Apple e cancellazione dell’account

La migrazione `20261130130000_account_privacy.sql` richiede una sessione attiva per cancellare i dati. Per il titolare richiede un accesso degli ultimi dieci minuti e una conferma esplicita se possiede un negozio. La cancellazione di un account Apple passa dalla Edge Function `apple-account`.

## Configurazione in staging

1. Configura Sign in with Apple per l’App ID nativo e abilita il provider Apple su Supabase. In Edge Secrets inserisci `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_CLIENT_ID` e `APPLE_PRIVATE_KEY`. Il client ID è il bundle ID dell’app firmata. La chiave privata è la chiave Sign in with Apple in formato PKCS#8.
2. Imposta `APPLE_TOKEN_ENCRYPTION_KEY` a 32 byte casuali codificati in base64 o base64url. Conserva la chiave nell’ambiente server e nel sistema di recupero dei segreti. Usa chiavi distinte per staging e produzione. Una sostituzione della chiave richiede la ricifratura delle credenziali esistenti o un nuovo accesso Apple degli utenti coinvolti.
3. Applica la migrazione e pubblica `apple-account` con la verifica JWT del gateway disattivata. La funzione verifica il token del chiamante tramite Supabase Auth. Per l’accesso da un dominio web diverso da quello attuale, configura `APPLE_ACCOUNT_WEB_ORIGINS` con le origini esatte, separate da virgole.
4. Collauda Sign in with Apple su un iPhone firmato, l’accesso con Google, la cancellazione del cliente e del titolare e il flusso che richiede un accesso recente. Verifica anche una perdita di rete dopo la revoca Apple e prima della conferma di cancellazione. La credenziale cifrata e lo stato della revoca permettono di riprendere l’operazione.
5. Pubblica l’informativa web prima di inviare la build ad App Review e usa lo stesso URL per la Privacy Policy in App Store Connect. Allinea le dichiarazioni App Privacy ai trattamenti effettivi e ai fornitori configurati.

Gli account Apple creati con la versione precedente possono non avere ancora una credenziale revocabile. L’interfaccia chiede di accedere di nuovo con Apple e riconfermare. Se l’utente non può più autenticarsi con Apple, gestisci la richiesta tramite il contatto nell’informativa, verifica l’identità del titolare e segui la procedura Apple per la revoca manuale.

[Revoca e cancellazione secondo Apple](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple) · [Sessioni Supabase](https://supabase.com/docs/guides/auth/sessions)
