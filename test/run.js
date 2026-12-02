/*
 * Test del parser fuori dal browser.
 *   cd brt-tracker/test && npm install linkedom && node run.js
 * Verifica selettori e decodifica email contro la fixture details.html.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let parseHTML;
try {
  ({ parseHTML } = require('linkedom'));
} catch (e) {
  console.error('Manca linkedom: esegui "npm install linkedom" in questa cartella.');
  process.exit(2);
}

const html = fs.readFileSync(path.join(__dirname, 'details.html'), 'utf8');
const parserSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'parse.js'), 'utf8');

class FakeEvent {
  constructor(type, opts) {
    this.type = type;
    this.bubbles = !!(opts && opts.bubbles);
  }
  preventDefault() {}
  stopPropagation() {}
}

const { document, window: domWindow } = parseHTML(html);

const sandbox = { console, URL, Date, String, Number, Array, Object, JSON, RegExp, Uint8Array, Error, Event: domWindow.Event };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(parserSrc, sandbox);
const P = sandbox.BRTParse;

const results = [];
const check = (name, cond, got) =>
  results.push({ name, ok: !!cond, got: cond ? undefined : JSON.stringify(got) });

const url = 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=08455109445702';
const p = P.parseParcel(document, url);

check('details-page', P.isDetailsPage(document) === true, P.isDetailsPage(document));
check('no-protection-form', P.parseProtection(document) === null, 'trovato');
check('code', p.code === '08455109445702', p.code);
check('sender', p.sender === 'EBAY GMBH', p.sender);
check('status-text', /è in viaggio/.test(p.status.text), p.status.text);
check('status-step', p.status.step === 1, p.status.step);
check('status-icon', p.status.icon === 'transit', p.status.icon);
check('address-name', p.address.name === 'GIOVANNI URSINI', p.address.name);
check('address-street', p.address.street === 'VIA TAURASIA 9', p.address.street);
check('address-zip', p.address.postalCode === '00183', p.address.postalCode);
check('address-city', p.address.city === 'ROMA', p.address.city);
check('address-phone', p.address.phone === '+393483853379', p.address.phone);
check('address-email-cf', p.address.email === '00953cca09f11a36d212@members.ebay.com', p.address.email);
check('shipment-number', p.shipment.number === '26551300051412', p.shipment.number);
check('shipment-brtcode', p.shipment.brtCode === '08455109445702', p.shipment.brtCode);
check('shipment-reference', p.shipment.reference === '', p.shipment.reference);
check('sender-name', p.shipment.senderName === 'EBAY GMBH', p.shipment.senderName);
check(
  'sender-address',
  p.shipment.senderAddress === 'ALBERT-EINSTEIN-RING 26 , 24040 KLEINMACHNOW, Italia',
  p.shipment.senderAddress
);
check('events-count', p.events.length === 3, p.events.length);
check('event0-time', p.events[0].time === '16:10', p.events[0]);
check('event0-text', /pronta per partire/.test(p.events[0].text), p.events[0].text);
check('event0-place', p.events[0].place === 'Stezzano, IT', p.events[0].place);
check('event2-text', /presa in carico/.test(p.events[2].text), p.events[2].text);
check('action-shop', !!p.actions.REDIRECT_TO_PARCEL_SHOP, Object.keys(p.actions));
check('action-date', !!p.actions.CHANGE_DELIVERY_DATE, Object.keys(p.actions));
check('cfemail-decoder', P.decodeCfEmail('a393939a9690') === '00953', P.decodeCfEmail('a393939a9690'));
check('code-from-url', P.codeFromUrl(url) === '08455109445702', P.codeFromUrl(url));

/* pagina di verifica (CAP + Turnstile) */
const protHtml = `<!doctype html><html><body>
  <form action="/it/mybrt/my-parcels/details/protection" method="post">
    <input type="hidden" name="_csrf" value="token">
    <input id="verificationCode" name="verificationCode" value="">
    <input type="hidden" name="turnstileResponse" value="">
    <input type="submit" name="validate" value="Conferma">
  </form>
</body></html>`;
const { document: protDoc } = parseHTML(protHtml);
const prot = P.parseProtection(protDoc);
check('protection-detected', !!prot && prot.codeInput && prot.codeInput.name === 'verificationCode', 'null');
check('protection-not-details', P.isDetailsPage(protDoc) === false, true);

/* pagina "spedizione non ancora associata" + form di ricerca */
const naDoc = parseHTML(fs.readFileSync(path.join(__dirname, 'not-associated.html'), 'utf8')).document;
const sf = P.parseSearchForm(naDoc);
check('not-assoc-rilevata', P.isNotAssociated(naDoc) === true, false);
check('search-form-trovato', !!sf && sf.valueInput.name === 'value', 'null');
check('search-form-turnstile', !!sf && sf.hasTurnstile === true, false);
check('search-form-csrf', !!sf && !!sf.form.querySelector('input[name="_csrf"]'), false);
check('search-form-action', !!sf && /\/my-parcels\/search$/.test(sf.form.getAttribute('action')), sf && sf.form.getAttribute('action'));
check('page-message', /non è ancora associata/.test(P.pageMessage(naDoc)), P.pageMessage(naDoc));
P.setInputValue(sf.valueInput, '08455109445702');
check('set-input-value', sf.valueInput.value === '08455109445702', sf.valueInput.value);

const fails = results.filter((r) => !r.ok);
results.forEach((r) => console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok ? '' : '  -> ' + r.got}`));
console.log(`\n${results.length - fails.length}/${results.length} passati`);

if (fails.length) {
  console.error(`\n${fails.length} test falliti`);
  process.exit(1);
}
