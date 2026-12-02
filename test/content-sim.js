/*
 * Simulazione del content script sulle fixture, con API chrome finte.
 *   node content-sim.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const parserSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'parse.js'), 'utf8');
const contentSrc = fs.readFileSync(path.join(__dirname, '..', 'content.js'), 'utf8');

class FakeEvent {
  constructor(type, opts) {
    this.type = type;
    this.bubbles = !!(opts && opts.bubbles);
  }
  preventDefault() {}
  stopPropagation() {}
}

/** Prepara la pagina, poi esegue parse.js + content.js come farebbe Chrome. */
function runPage(html, href, opts) {
  const { document, window } = parseHTML(html);
  const sent = [];
  const store = {};
  const options = opts || {};

  if (options.prepare) options.prepare(document);

  const sandbox = {
    document,
    location: { href },
    chrome: {
      runtime: {
        sendMessage: (m) => {
          sent.push(m);
          if (m && m.type === 'BRT_GET_CAP') {
            return Promise.resolve({ cap: options.getCap ? options.getCap() : '' });
          }
          return Promise.resolve({ ok: true });
        },
      },
    },
    sessionStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => {
        store[k] = String(v);
      },
    },
    setTimeout,
    clearTimeout,
    console,
    URL,
    Date,
    Event: window.Event || FakeEvent,
    Number,
    String,
    Array,
    Object,
    JSON,
    Math,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(parserSrc, sandbox);
  vm.runInContext(contentSrc, sandbox);
  return { sent, document };
}

const results = [];
const check = (name, cond, got) => results.push({ name, ok: !!cond, got: cond ? undefined : JSON.stringify(got) });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PROTECTION_HTML = `<html><body>
  <form action="/it/mybrt/my-parcels/details/protection" method="post">
    <input type="hidden" name="_csrf" value="t">
    <input id="verificationCode" name="verificationCode" value="">
    <input type="hidden" name="turnstileResponse" value="">
    <input type="submit" name="validate" value="Conferma">
  </form></body></html>`;

(async function main() {
  /* 1. pagina dettagli -> BRT_DATA */
  {
    const html = fs.readFileSync(path.join(__dirname, 'details.html'), 'utf8');
    const page = runPage(html, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702');
    const data = page.sent.find((m) => m.type === 'BRT_DATA');
    check('detail: invia BRT_DATA', !!data, page.sent.map((m) => m.type));
    check('detail: codice', data && data.payload.code === '08455109445702', data && data.payload.code);
    check('detail: eventi', data && data.payload.events.length === 3, data && data.payload.events.length);
    check('detail: nessun avviso', !page.sent.some((m) => m.type !== 'BRT_DATA'), page.sent.map((m) => m.type));
  }

  /* 2. "spedizione non ancora associata" -> rimanda il codice nel form di ricerca */
  {
    const html = fs.readFileSync(path.join(__dirname, 'not-associated.html'), 'utf8');
    let submitted = 0;
    let formEl = null;
    let inputEl = null;

    const page = runPage(html, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=179124300689315', {
      prepare: (doc) => {
        formEl = doc.querySelector('form');
        inputEl = formEl.querySelector('input[name="value"]');
        formEl.querySelector('input[name="turnstileResponse"]').value = '1.' + 'x'.repeat(80);
        formEl.submit = () => {
          submitted += 100;
        };
        formEl.requestSubmit = () => {
          submitted += 1;
        };
        inputEl.value = '';
      },
    });

    await wait(600);

    check('assoc: codice reinserito', inputEl.value === '179124300689315', inputEl.value);
    check('assoc: form inviato una volta', submitted === 1, submitted);
    check('assoc: nessun errore', !page.sent.some((m) => m.type === 'BRT_ERROR' || m.type === 'BRT_MANUAL'), page.sent);
    check('assoc: csrf conservato', !!formEl.querySelector('input[name="_csrf"]').value, true);
  }

  /* 3. pagina CAP senza CAP -> BRT_MANUAL "cap" e nessun invio */
  {
    let submitted = 0;
    const page = runPage(PROTECTION_HTML, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702', {
      prepare: (doc) => {
        doc.querySelector('form').requestSubmit = () => {
          submitted += 1;
        };
      },
    });
    await wait(200);
    check('cap: chiede intervento', page.sent.some((m) => m.type === 'BRT_MANUAL' && m.reason === 'cap'), page.sent);
    check('cap: non invia senza CAP', submitted === 0, submitted);
  }

  /* 4. "non associata" senza form -> BRT_MANUAL "search", scheda lasciata aperta */
  {
    const html = fs.readFileSync(path.join(__dirname, 'not-associated.html'), 'utf8');
    const page = runPage(html, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=99999999999999', {
      prepare: (doc) => {
        const form = doc.querySelector('form');
        if (form) form.remove();
      },
    });
    await wait(2800);
    check(
      'assoc-manuale: chiede intervento',
      page.sent.some((m) => m.type === 'BRT_MANUAL' && m.reason === 'search'),
      page.sent
    );
    check('assoc-manuale: nessuna chiusura', !page.sent.some((m) => m.type === 'BRT_ERROR'), page.sent.map((m) => m.type));
  }

  /* 5. CAP inserito nel popup -> la pagina lo preleva e invia da sola */
  {
    let capCalls = 0;
    let submitted = 0;
    let inputEl = null;

    runPage(PROTECTION_HTML, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702', {
      prepare: (doc) => {
        const form = doc.querySelector('form');
        form.querySelector('input[name="turnstileResponse"]').value = '1.' + 'z'.repeat(80);
        inputEl = form.querySelector('input[name="verificationCode"]');
        form.requestSubmit = () => {
          submitted += 1;
        };
      },
      // il popup scrive il CAP dopo ~300 ms
      getCap: () => (++capCalls > 1 ? '00183' : ''),
    });

    await wait(1600);
    check('overlay-cap: applicato al form', inputEl.value === '00183', inputEl.value);
    check('overlay-cap: form inviato', submitted === 1, submitted);
  }

  /* 6. form senza _csrf: lo aggiunge dal meta tag prima dell'invio */
  {
    const html = `<html><head><meta name="_csrf" content="META-TOKEN"></head><body>
      <form action="/it/mybrt/my-parcels/details/protection" method="post">
        <input id="verificationCode" name="verificationCode" value="">
        <input type="hidden" name="turnstileResponse" value="">
        <input type="submit" name="validate" value="Conferma">
      </form></body></html>`;
    let submitted = 0;
    let csrf = '';
    runPage(html, 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702', {
      prepare: (doc) => {
        const form = doc.querySelector('form');
        form.querySelector('input[name="turnstileResponse"]').value = '1.' + 'q'.repeat(80);
        form.requestSubmit = () => {
          submitted += 1;
          const input = form.querySelector('input[name="_csrf"]');
          csrf = input ? input.value : '';
        };
      },
      getCap: () => '00183',
    });
    await wait(900);
    check('csrf: aggiunto dal meta', csrf === 'META-TOKEN', csrf);
    check('csrf: form inviato', submitted === 1, submitted);
  }

  const fails = results.filter((r) => !r.ok);
  results.forEach((r) => console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  -> ' + r.got}`));
  console.log(`\n${results.length - fails.length}/${results.length} passati`);
  process.exit(fails.length ? 1 : 0);
})();
