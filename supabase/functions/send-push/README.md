# Web Push su Supabase

Il codice in questa cartella e la migrazione `20261130120000_secure_web_push.sql` sono condivisi da BarberBook e BarberBook-Web. Esegui il rilascio una sola volta per progetto Supabase.

## Attivazione in staging

1. Crea un segreto casuale dedicato al cron, di almeno 32 caratteri ASCII. Configura lo stesso valore come `PUSH_CRON_SECRET` nei segreti Edge e come `barberbook_push_cron_secret` in Vault. I progetti staging e produzione devono usare valori distinti.
2. Salva in Vault l’URL del progetto corrente come `barberbook_project_url`. Limita l’accesso a Vault e alla coda interna di `pg_net`, che contiene temporaneamente gli header in chiaro. Configura anche `VAPID_SUBJECT`, `VAPID_PUBLIC_KEY` e `VAPID_PRIVATE_KEY`. Mantieni la coppia VAPID esistente per conservare le sottoscrizioni già attive.
3. Applica la migrazione con il ruolo che ha creato il cron `send-push`. Pubblica la nuova Edge Function subito dopo, con verifica JWT del gateway disattivata e la verifica del segreto effettuata dal codice. Durante il passaggio, la coda conserva le nuove notifiche finché il worker è disponibile.
4. Controlla che esista un solo job `send-push`. Verifica una risposta 401 senza il segreto e una consegna reale su ogni browser supportato, poi controlla gli esiti nella tabella `public.web_push_deliveries`. Il comando `zsh supabase/tests/run-local.sh` verifica le autorizzazioni e la coda con dati sintetici.

Gli stati della coda sono `pending`, `sent`, `failed` e `skipped`. La tabella `notifications` conserva l’evento, mentre la tabella delle consegne registra tentativi ed esiti per dispositivo. Un esito `sent` indica che il servizio push ha accettato il messaggio. Se il servizio lo accetta e il worker si interrompe prima di registrare l’esito, la consegna può essere ritentata. Il topic stabile permette al provider di sostituire una copia ancora in coda. Al primo invio dopo la migrazione, una vecchia notifica pendente e già consegnata solo a parte può essere ripetuta, perché la coda precedente registrava gli esiti per notifica.

[Aggiornamento della configurazione Cron e Vault](https://supabase.com/docs/guides/functions/schedule-functions)
