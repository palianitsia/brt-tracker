# BRT Tracker

Estensione **Chrome / Edge (Manifest V3)** che legge le tue spedizioni **myBRT** in una scheda
nascosta e le mostra in un popup: stato, indirizzo di consegna, numero spedizione e cronologia
completa — senza aprire il sito.

> Progetto **non ufficiale**, non affiliato a BRT S.p.A. Usa la tua sessione myBRT e i tuoi
> dati. Nessuna informazione lascia il browser.

**Stato:** 1.0.3 · testata con myBRT 3.180.1 (dicembre 2026) · Chrome/Edge 116+

---

## English summary

A Chrome/Edge MV3 extension that reads your own myBRT parcel pages in a background tab and
shows status, delivery address and tracking history in a popup. myBRT protects details with
Cloudflare Turnstile plus a delivery CAP and has no public API, so scraping with curl or
headless Playwright does not work; the extension drives the real page instead (cookies, CSRF
and Turnstile stay in your browser) and parses the server-rendered HTML. No server, no cookie
reading, no CAPTCHA bypass, no remote code.

---

## Screenshot

| Elenco delle spedizioni | Impostazioni e CAP salvati |
|---|---|
| ![Elenco delle spedizioni nel popup](docs/popup-list.png) | ![Impostazioni dell'estensione](docs/popup-settings.png) |

Il popup è largo 400 px: stato, mittente e ultimo evento in lista; il dettaglio apre indirizzo,
numero spedizione e timeline.

---

## Il problema: perché una "semplice ricerca" non è semplice

myBRT non espone un'API pubblica per i dettagli di una spedizione. La pagina
`/it/mybrt/my-parcels/incoming?parcelNumber=…` è HTML server-side (Thymeleaf), ma è protetta su
tre livelli:

| Barriera | Effetto pratico |
|---|---|
| **Cloudflare Turnstile** su ricerca e verifica | token monouso, generato solo da una pagina reale; `curl`/`requests` falliscono |
| **CAP di consegna** (`verificationCode`) | senza il CAP il server non mostra i dettagli, anche con sessione valida |
| **Sessione legata all'IP** (`__cf_bm`, `JSESSIONID`, `SSOAuthentication`) | i cookie non sono trasferibili su un server o su un'altra macchina |

In più, il `GET` diretto **non associa** la spedizione alla sessione: se il pacco non è già
nella lista, la pagina risponde *"La spedizione non è ancora associata al tuo account"*.
L'associazione avviene solo con un `POST` al form di ricerca, che porta il token Turnstile.
E `x-frame-options: DENY` impedisce di caricare la pagina in un iframe.

Risultato: un tracker "server-side" non è realizzabile; l'unica strada affidabile è
**un'estensione che guida la pagina vera** dentro il browser dell'utente.

## Come funziona

```
popup
  │ TRACK(code) / SUBMIT_CAP(code, cap)
  ▼
service worker (background.js)
  │ chrome.tabs.create({ active: false })
  ▼
content script sulla pagina mybrt.it
  │ BRT_DATA / BRT_MANUAL / BRT_ERROR
  ▼
chrome.storage.local
  │
  └──▶ popup: STATE, badge, notifiche
```

Sequenza tipica:

1. il popup invia `TRACK(code)`;
2. il service worker apre la pagina in una scheda **inattiva**;
3. il content script riconosce il tipo di pagina e agisce:

   - **dettagli** → estrae i dati e li manda al service worker;
   - **"spedizione non associata"** → reinserisce il codice nel form di ricerca e invia il
     form nativo (il token Turnstile lo genera il widget della pagina);
   - **form CAP** → compila il CAP e invia `/details/protection`;
   - **challenge Cloudflare** → attende il reload automatico;

4. il service worker salva tutto, chiude la scheda, aggiorna badge e notifiche.

Il tutto avviene in una scheda che l'utente non vede: l'unica interazione richiesta è il CAP
la prima volta (e un eventuale click su Turnstile se Cloudflare lo richiede).

## Il protocollo di myBRT (note di reverse engineering)

Osservato a dicembre 2026. Utile a chi vuole capire il flusso, non è documentazione ufficiale.

### 1. Associazione / risoluzione del codice

```http
POST /it/mybrt/my-parcels/search
Content-Type: application/x-www-form-urlencoded

_csrf=<token>&value=<codice>&turnstileResponse=<token>
```

`302 Found → /it/mybrt/my-parcels/incoming?parcelNumber=<BRTcode>`

- Il server **risolve** codici diversi nel BRTcode interno (es. `179124300689315` →
  `08455109445702`).
- È anche il passaggio che **associa** la spedizione alla sessione ospite.
- Senza questo POST il GET diretto mostra l'errore "non associata".

### 2. Verifica del CAP

```http
POST /it/mybrt/my-parcels/details/protection
Content-Type: application/x-www-form-urlencoded

_csrf=<token>
parcelType=INCOMING
verificationCode=<CAP>
turnstileResponse=<token>
shipmentNumber=<BRTcode>
shipmentType=PARCEL_DETAILS
parcelNumber=<BRTcode>
validate=Conferma
```

`302 Found → /it/mybrt/my-parcels/incoming?parcelNumber=<BRTcode>`

Il CAP è il codice postale di consegna (o un PIN, se il mittente lo ha fornito). Il
`_csrf` è nella pagina come campo nascosto del form, altrimenti nel `meta[name="_csrf"]`.

### 3. Dettagli

`GET /it/mybrt/my-parcels/incoming?parcelNumber=<BRTcode>` restituisce l'HTML con:

- stato e barra di avanzamento (`.parcelStatusBox`, `.progressbar.progress_N`);
- indirizzo di consegna (`.delivery-data`, `.block-data.box-4`);
- numero spedizione, BRTcode, riferimento (`.additional-data .block-data`);
- mittente (`.additional-data .block-data.box-2`);
- timeline (`.content-holder-track .content-item-track`).

L'email del destinatario è offuscata da Cloudflare (`a[data-cfemail]`): il parser la
decodifica con lo XOR standard (`decodeCfEmail`), senza eseguire script esterni.

## Il CAP dentro il popup

Il CAP è l'unico dato che l'estensione non può indovinare. Il flusso è pensato per non farti
cercare schede in background:

1. il content script non trova il CAP in `chrome.storage.local` e invia `BRT_MANUAL: cap`;
2. il popup apre un overlay e chiede il CAP;
3. alla conferma il service worker salva il CAP **su tutti i codici collegati** (codice
   inserito, codice risolto da myBRT, numero spedizione) e ricarica la scheda in background;
4. il content script riparte, trova il CAP, compila il campo e invia il form;
5. se myBRT rifiuta il CAP due volte, il CAP viene dimenticato e l'overlay riappare.

Lo stesso CAP può essere digitato direttamente nella pagina: il content script lo intercetta
al submit, lo salva e lo riusa.

## Modello dati e messaggi

Tutto vive in `chrome.storage.local` sotto la chiave `brtState`:

```jsonc
{
  "v": 1,
  "shipments": {
    "08455109445702": {
      "code": "08455109445702",
      "addedAt": 1796229510000,
      "updatedAt": 1796233000000,
      "data": { "status": {}, "address": {}, "shipment": {}, "events": [], "actions": {} },
      "unseen": 0,          // aggiornamenti non visti (badge)
      "refreshing": 0,      // timestamp del job in corso
      "lastError": "",
      "lastManual": "",     // "cap" | "search" | "turnstile" | "challenge"
      "capSentAt": 0
    }
  },
  "caps": { "08455109445702": "01234" },
  "jobs": { "1234": { "code": "08455109445702", "startedAt": 0, "reason": "manual" } },
  "queue": [],
  "settings": { "notify": true, "autoRefreshMin": 0 }
}
```

Protocollo interno (tutti messaggi `chrome.runtime`):

| Messaggio | Direzione | Ruolo |
|---|---|---|
| `TRACK` | popup → SW | avvia un job per un codice |
| `SUBMIT_CAP` | popup → SW | salva il CAP e riavvia la scheda |
| `STATE` | popup → SW | legge lo stato completo |
| `BRT_STATE_CHANGED` | SW → popup | notifica di cambiamento |
| `BRT_DATA` | content → SW | payload estratto dalla pagina |
| `BRT_MANUAL` | content → SW | serve un intervento (`cap`, `search`, `turnstile`, `challenge`) |
| `BRT_ERROR` | content → SW | errore di lettura con messaggio della pagina |
| `BRT_GET_CAP` / `BRT_SAVE_CAP` | content ↔ SW | scambio del CAP durante il flusso |
| `REFRESH_ALL`, `REMOVE`, `MARK_SEEN`, `SETTINGS`, `OPEN`, `FOCUS_TAB`, `CLEAR_ALL` | popup → SW | azioni UI |

## Cosa l'estensione non fa (per scelta)

- **Non legge i cookie**: nessun permesso `cookies`, nessuna esportazione di sessione.
- **Non aggira Cloudflare**: usa il widget Turnstile della pagina; se chiede un click, lo
  chiede all'utente.
- **Non usa codice remoto**: niente `eval`, niente script esterni, tutto nel pacchetto.
- **Non invia dati**: nessun server, nessuna telemetria, nessun analytics.
- **Non tocca il sito** più di quanto farebbe una navigazione normale: apre la pagina, compila
  i form come farebbe l'utente e legge l'HTML.

## Installazione

Requisiti: Chrome/Edge 116+.

1. Apri `chrome://extensions` (Edge: `edge://extensions`).
2. Attiva **Modalità sviluppatore**.
3. **Carica estensione non pacchettizzata** e seleziona la cartella che contiene
   `manifest.json`.
4. Fissa l'icona nella barra.

In alternativa scompatta l'ultima release (`brt-tracker-x.y.z.zip`) e carica la cartella.

## Uso

1. Incolla il **BRTcode** (es. `08455109445702`) e premi **Aggiungi**.
2. Se serve il CAP, inseriscilo nell'overlay: l'estensione lo passa alla pagina in background.
3. I dati compaiono nel popup: stato, indirizzo, spedizione, timeline.
4. **Aggiorna** rilegge la spedizione; l'aggiornamento automatico (30 min / 1 h / 3 h) è
   opzionale e apre una scheda in background, una spedizione alla volta.
5. Badge sull'icona e notifica quando cambia lo stato.

## Sviluppo e test

```
brt-tracker/
├── manifest.json
├── background.js          service worker: job, storage, badge, notifiche, alarm
├── content.js             associazione, CAP, attesa Turnstile, estrazione
├── lib/parse.js           parser DOM puro (nessuna dipendenza)
├── popup.html|css|js      interfaccia
├── icons/                 16/32/48/128
├── docs/                  screenshot usati nel README
├── tools/make_icons.py    rigenera le icone (Pillow)
├── LICENSE                MIT
└── test/
    ├── details.html       fixture: pagina dettagli
    ├── not-associated.html fixture: "spedizione non ancora associata" + form
    ├── run.js             36 test: selettori, email Cloudflare, form CAP/ricerca
    ├── content-sim.js     16 test: content script con API chrome finte
    ├── validate.js        manifest e file referenziati
    ├── encoding.js        niente BOM / mojibake
    └── audit.js           coerenza id HTML e tipi di messaggio
```

```bash
cd test
npm install linkedom
npm test          # 36/36 + 16/16
npm run audit
```

I test girano su fixture HTML reali (snapshot della pagina), con `linkedom` come DOM: non
serve un browser né una sessione myBRT. Per aggiornare i selettori basta sostituire la
fixture e rilanciare `npm test`.

Dopo una modifica: `chrome://extensions` → ricarica l'estensione; se cambi `content.js`
ricarica anche la scheda myBRT aperta.

## Limiti noti

- **Turnstile non è aggirabile**: se Cloudflare chiede un controllo interattivo serve un click.
- **Selettori fragili**: se myBRT cambia l'HTML, il parser va aggiornato (`lib/parse.js` +
  fixture). Il test dice subito quale selettore si è rotto.
- **Solo browser aperti**: è un'estensione, non un servizio; non gira a browser chiuso.
- **CAP non indovinabile**: è il CAP di consegna (o il PIN del mittente) e il primo
  inserimento è manuale; poi resta salvato per quel codice.
- **Nessuna build Firefox**: il codice è compatibile, ma il manifest va adattato
  (`background.scripts` invece di `service_worker`).
- **Non è sul Chrome Web Store** (e probabilmente non ci sarà): richiederebbe una revisione
  con accesso a una spedizione reale e a un CAP, e la policy su impersonation/IP rende
  rischioso l'uso del marchio BRT.

## Privacy

- I dati (nome, indirizzo, telefono, email, eventi) restano in `chrome.storage.local`, nel
  profilo del browser.
- Nessun server, nessun invio, nessuna telemetria.
- I dati si cancellano da **Impostazioni → Cancella tutti i dati** (o disinstallando).
- L'estensione non ha il permesso `cookies`: la sessione myBRT resta del browser.

## Disclaimer

Progetto indipendente, **non affiliato a BRT S.p.A.** e non approvato da BRT. "BRT" e "myBRT"
sono marchi dei rispettivi titolari e sono citati solo per descrivere la compatibilità.
L'accesso automatizzato a un sito può essere vietato dai suoi termini di servizio: usala per
le tue spedizioni, con volumi bassi, e verifica i termini applicabili. Nessuna garanzia:
il software è fornito "così com'è".

## Contribuire

- Se un selettore si rompe, apri una issue con la pagina che fallisce **senza dati personali**
  (sostituisci nome, indirizzo, telefono, email) e con il messaggio d'errore del popup.
- `npm test` deve restare verde: i test sono la rete di sicurezza quando myBRT cambia l'HTML.
- PR piccole e mirate, una funzionalità per volta.

## Licenza

MIT — vedi [LICENSE](LICENSE).
