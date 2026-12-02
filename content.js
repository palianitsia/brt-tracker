/*
 * BRT Tracker - content script su mybrt.it
 *
 * Non fa richieste HTTP "a mano": usa la pagina vera, quindi cookie di sessione,
 * token CSRF e Turnstile restano quelli del browser (non aggirabili da fuori).
 *
 * Tre compiti, in ordine di priorità:
 *  1. pagina dettagli            -> estrae i dati e li manda al service worker
 *  2. form "associa spedizione"  -> rimanda il codice con il token Turnstile
 *     (POST /my-parcels/search: è il passaggio che manca quando la pagina dice
 *      "La spedizione non è ancora associata al tuo account")
 *  3. form CAP /details/protection -> compila il CAP e invia
 */
(function () {
  'use strict';

  const P = window.BRTParse;
  if (!P) return;

  const ASSOC_KEY = 'brtAssocAttempts';
  const CAP_KEY = 'brtCapAttempts';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (msg) => {
    try {
      chrome.runtime.sendMessage(msg);
    } catch (e) {
      /* service worker non disponibile: ignora */
    }
  };
  const codeNow = () => P.codeFromUrl(location.href);

  /* ------------------------------------------------------------------ detail */

  if (P.isDetailsPage(document)) {
    send({ type: 'BRT_DATA', payload: P.parseParcel(document, location.href) });
    return;
  }

  /* ------------------------------------------------------------------ CAP */

  const protection = P.parseProtection(document);
  if (protection) {
    handleProtection(protection);
    return;
  }

  /* ------------------------------------------------- challenge Cloudflare */

  const title = (document.title || '').toLowerCase();
  const isChallenge =
    /just a moment|un momento|verifica di sicurezza|attention required/.test(title) ||
    !!document.querySelector('#challenge-running, #challenge-form, #cf-challenge-running');

  if (isChallenge) {
    // La pagina di challenge si ricarica da sola: il nuovo documento farà ripartire
    // questo script. Se dopo un minuto siamo ancora qui, serve l'intervento umano.
    setTimeout(() => send({ type: 'BRT_MANUAL', reason: 'challenge' }), 60000);
    return;
  }

  /* -------------------------------------------- associazione della spedizione */

  const search = P.parseSearchForm(document);
  if (search && codeNow()) {
    handleAssociate(search);
    return;
  }

  /* ----------------------------------------------- pagina sconosciuta / errore */

  setTimeout(() => {
    if (P.isDetailsPage(document)) {
      send({ type: 'BRT_DATA', payload: P.parseParcel(document, location.href) });
      return;
    }
    // Caso "spedizione non associata" senza form riconosciuto: meglio lasciare la
    // scheda aperta (serve un'azione dell'utente) che chiuderla con un errore.
    if (P.isNotAssociated(document)) {
      send({ type: 'BRT_MANUAL', reason: 'search' });
      return;
    }
    const message = P.pageMessage(document) || P.clean(document.title) || 'Pagina inattesa';
    send({ type: 'BRT_ERROR', code: codeNow(), message: message });
  }, 2500);

  /* ---------------------------------------------------------------- helpers */

  function findToken(form) {
    return (
      form.querySelector('input[name="turnstileResponse"], input[name="cf-turnstile-response"]') ||
      document.querySelector('input[name="turnstileResponse"], input[name="cf-turnstile-response"]')
    );
  }

  /**
   * Il POST di myBRT porta sempre `_csrf`. Se il form non lo contiene come campo
   * nascosto, lo prendiamo dal meta tag della pagina: senza, il server risponde
   * 302 sulla stessa schermata e il CAP sembra "non inviato".
   */
  function ensureCsrf(form) {
    if (!form || form.querySelector('input[name="_csrf"]')) return;
    const meta = document.querySelector('meta[name="_csrf"]');
    if (!meta || !meta.content) return;
    const input = document.createElement('input');
    input.type = 'hidden';
    input.name = '_csrf';
    input.value = meta.content;
    form.appendChild(input);
  }

  function waitForToken(form, timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        const el = findToken(form);
        if (el && el.value && el.value.length > 30) return resolve(true);
        if (Date.now() - started > timeoutMs) return resolve(false);
        setTimeout(tick, 250);
      };
      tick();
    });
  }

  /**
   * Aspetta il token Turnstile; se non arriva in fretta avvisa che serve un click,
   * ma continua a sorvegliare: appena l'utente risolve, il form parte da solo.
   */
  async function ensureToken(form, firstWaitMs) {
    if (await waitForToken(form, firstWaitMs)) return true;
    send({ type: 'BRT_MANUAL', reason: 'turnstile' });
    return waitForToken(form, 120000);
  }

  function readTries(key, code) {
    try {
      return Number(sessionStorage.getItem(key + ':' + code) || 0);
    } catch (e) {
      return 0;
    }
  }

  function writeTries(key, code, n) {
    try {
      sessionStorage.setItem(key + ':' + code, String(n));
    } catch (e) {
      /* storage negato: pazienza */
    }
  }

  function readRaw(key) {
    try {
      return sessionStorage.getItem(key) || '';
    } catch (e) {
      return '';
    }
  }

  function writeRaw(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch (e) {
      /* storage negato: pazienza */
    }
  }

  /**
   * Aspetta che compaia un CAP in chrome.storage: ce lo scrive il popup quando
   * l'utente lo inserisce nell'overlay. Cosi' la scheda resta in background e
   * l'utente non deve cercarla.
   */
  function waitForCap(code, timeoutMs) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = async () => {
        try {
          const cfg = await chrome.runtime.sendMessage({ type: 'BRT_GET_CAP', code: code });
          if (cfg && cfg.cap) return resolve(String(cfg.cap));
        } catch (e) {
          /* service worker addormentato: riprova */
        }
        if (Date.now() - started > timeoutMs) return resolve('');
        setTimeout(tick, 2500);
      };
      setTimeout(tick, 300);
    });
  }

  /**
   * Rimanda il codice nel form di ricerca: è così che myBRT associa la spedizione
   * alla sessione (POST /my-parcels/search con value + turnstileResponse).
   * L'invio è quello nativo della pagina, quindi il token lo genera il suo widget.
   */
  async function handleAssociate(search) {
    const code = codeNow();
    const tries = readTries(ASSOC_KEY, code);

    if (tries >= 2) {
      send({
        type: 'BRT_ERROR',
        code: code,
        message: P.pageMessage(document) || 'La spedizione non è ancora associata al tuo account',
      });
      return;
    }
    writeTries(ASSOC_KEY, code, tries + 1);

    P.setInputValue(search.valueInput, code);
    await sleep(200);

    if (search.hasTurnstile && !(await ensureToken(search.form, 15000))) return;

    ensureCsrf(search.form);
    P.submitForm(search.form);
  }

  async function handleProtection(protection) {
    const form = protection.form;
    const codeInput = protection.codeInput;
    const code = codeNow();

    let cap = '';
    try {
      const cfg = await chrome.runtime.sendMessage({ type: 'BRT_GET_CAP', code: code });
      cap = (cfg && cfg.cap) || '';
    } catch (e) {
      cap = '';
    }

    // Impara il CAP quando è l'utente a digitarlo, così la volta dopo è automatico.
    form.addEventListener(
      'submit',
      () => {
        if (codeInput && codeInput.value.trim()) {
          send({ type: 'BRT_SAVE_CAP', code: code, cap: codeInput.value.trim() });
        }
      },
      true
    );

    if (!cap) {
      // Nessun CAP salvato: lo chiediamo al popup (overlay) e restiamo in ascolto.
      send({ type: 'BRT_MANUAL', reason: 'cap' });
      cap = await waitForCap(code, 10 * 60 * 1000);
      if (!cap) return;
    }

    // Un CAP diverso da quello provato prima azzera i tentativi (l'utente l'ha
    // corretto, oppure arriva dal popup dopo un rifiuto).
    const lastCapKey = CAP_KEY + ':last:' + code;
    if (readRaw(lastCapKey) !== cap) {
      writeTries(CAP_KEY, code, 0);
      writeRaw(lastCapKey, cap);
    }

    let tries = readTries(CAP_KEY, code);
    if (tries >= 2) {
      // Due invii automatici rifiutati: il CAP salvato è sbagliato. Dimenticalo e
      // chiedine uno nuovo, senza chiudere la scheda.
      send({ type: 'BRT_SAVE_CAP', code: code, cap: '' });
      writeTries(CAP_KEY, code, 0);
      send({ type: 'BRT_MANUAL', reason: 'cap' });
      cap = await waitForCap(code, 10 * 60 * 1000);
      if (!cap) return;
      tries = 0;
    }
    writeTries(CAP_KEY, code, tries + 1);

    if (codeInput && !codeInput.value) P.setInputValue(codeInput, cap);

    if (!(await ensureToken(form, 20000))) return;

    ensureCsrf(form);
    send({ type: 'BRT_SAVE_CAP', code: code, cap: cap });
    P.submitForm(form);
  }
})();
