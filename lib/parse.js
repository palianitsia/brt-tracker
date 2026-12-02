/*
 * BRT Tracker - parser della pagina "my-parcels/incoming" di mybrt.it
 * Nessuna dipendenza: accetta un Document oppure un Element come radice.
 * Espone window.BRTParse (usato dal content script e dal test headless).
 */
(function (global) {
  'use strict';

  const clean = (v) => String(v == null ? '' : v).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  const text = (el) => (el ? clean(el.textContent) : '');
  const first = (root, sel) => (root && root.querySelector ? root.querySelector(sel) : null);

  /** Decodifica l'email offuscata da Cloudflare (#email-protection / data-cfemail). */
  function decodeCfEmail(hex) {
    if (!hex || hex.length < 4 || hex.length % 2 !== 0) return '';
    try {
      const parts = hex.match(/../g).map((h) => parseInt(h, 16));
      const key = parts[0];
      let out = '';
      for (let i = 1; i < parts.length; i += 1) out += String.fromCharCode(parts[i] ^ key);
      return out;
    } catch (e) {
      return '';
    }
  }

  function textOfSiblings(p) {
    if (!p || !p.parentElement) return '';
    const ps = Array.from(p.parentElement.querySelectorAll('p')).filter((x) => x !== p);
    return text(ps[0]);
  }

  function emailIn(scope) {
    const a = scope.querySelector('a[data-cfemail]');
    if (a) {
      const decoded = decodeCfEmail(a.getAttribute('data-cfemail'));
      if (decoded) return decoded;
    }
    const m = text(scope).match(/[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/);
    return m ? m[0] : '';
  }

  /* ---------------------------------------------------------------- pagine */

  function isDetailsPage(root) {
    return !!(root && (root.querySelector('.parcelContent .deliveryStatus') || root.querySelector('.content-holder-track')));
  }

  function parseProtection(root) {
    const input = first(root, 'input[name="verificationCode"]');
    const form = (input && input.closest && input.closest('form')) || first(root, 'form[action*="/details/protection"]');
    if (!form) return null;
    return { form: form, codeInput: input || first(form, 'input[name="verificationCode"]') };
  }

  /**
   * Form di ricerca/associazione ("Inserisci il codice"): POST /my-parcels/search
   * con value + turnstileResponse. Presente anche sulla pagina
   * "La spedizione non è ancora associata al tuo account".
   */
  function parseSearchForm(root) {
    const inputs = Array.from(root.querySelectorAll('form input[name="value"], form input[name="parcelNumber"]'));
    for (const valueInput of inputs) {
      const form = valueInput.closest ? valueInput.closest('form') : null;
      if (!form) continue;
      const tokenInput =
        form.querySelector('input[name="turnstileResponse"], input[name="cf-turnstile-response"]') ||
        root.querySelector('input[name="turnstileResponse"], input[name="cf-turnstile-response"]');
      const hasTurnstile =
        !!tokenInput || !!form.querySelector('.cf-turnstile, [data-sitekey]') || !!root.querySelector('.cf-turnstile, [data-sitekey]');
      return { form: form, valueInput: valueInput, tokenInput: tokenInput, hasTurnstile: hasTurnstile };
    }
    return null;
  }

  function setInputValue(input, value) {
    if (!input) return;
    if (input.focus) input.focus();
    input.value = value;
    ['input', 'change'].forEach((name) => {
      input.dispatchEvent(new Event(name, { bubbles: true }));
    });
  }

  function submitForm(form) {
    if (!form) return;
    const btn = form.querySelector('button[type="submit"], input[type="submit"]');
    try {
      if (form.requestSubmit) form.requestSubmit(btn || undefined);
      else form.submit();
    } catch (e) {
      if (form.submit) form.submit();
    }
  }

  /** Messaggio visibile della pagina (errori myBRT), utile per il popup. */
  function pageMessage(root) {
    const box = first(root, '.alert, .t-alert-error, [role="alert"], .error');
    const t = text(box) || text(first(root, 'main h1, main h2, h1, h2'));
    return clean(t).slice(0, 300);
  }

  function isNotAssociated(root) {
    const t = clean(root && (root.body ? root.body.textContent : root.textContent));
    return /non\s+(?:è|e)\s+ancora\s+associat/i.test(t) || /spedizione[^.]{0,60}non\s+associat/i.test(t);
  }

  function codeFromUrl(url) {
    try {
      return new URL(url).searchParams.get('parcelNumber') || '';
    } catch (e) {
      return '';
    }
  }

  /* ---------------------------------------------------------------- sezioni */

  function parseDelivery(root) {
    const out = { name: '', addressLine: '', street: '', postalCode: '', city: '', phone: '', email: '' };
    const box = first(root, '.delivery-data');
    if (!box) return out;

    out.name = text(first(box, '.block-data .block-data-label'));

    const loc = first(box, '.delivery-address-icon.location');
    if (loc) {
      const line = textOfSiblings(loc);
      out.addressLine = line;
      const m = line.match(/^(.*?)\s*,\s*(\d{5})\s+(.+)$/);
      if (m) {
        out.street = clean(m[1]);
        out.postalCode = m[2];
        out.city = clean(m[3]);
      } else {
        out.street = line;
      }
    }

    const phone = first(box, '.delivery-address-icon.cellphone');
    if (phone) out.phone = textOfSiblings(phone);

    const mail = first(box, '.delivery-address-icon.email');
    if (mail) out.email = emailIn(mail.parentElement || box);

    return out;
  }

  function parseShipmentInfo(root) {
    const info = {};
    root.querySelectorAll('.additional-data .block-data p').forEach((p) => {
      const spans = Array.from(p.children).filter((c) => c.tagName === 'SPAN');
      if (spans.length >= 2) {
        info[text(spans[0]).replace(/\s*:$/, '')] = text(spans[1]);
      }
    });
    return info;
  }

  function parseSender(root, info) {
    const out = { name: '', addressLines: [] };
    const wrap = first(root, '.additional-data.full-width .block-data.box-2');
    if (wrap) {
      const label = first(wrap, '.block-data-label');
      const ps = Array.from(wrap.querySelectorAll('p')).filter((p) => p !== label);
      out.addressLines = ps.map(text).filter(Boolean);
      out.name = out.addressLines.shift() || '';
    }
    if (!out.name) out.name = text(first(root, '.parcelSender h4 span:last-child'));
    if (!out.name && info) out.name = info['Mittente'] || '';
    return out;
  }

  function parseTimeline(root) {
    return Array.from(root.querySelectorAll('.content-holder-track .content-item-track')).map((li) => ({
      date: text(first(li, '.entry-date')),
      time: text(first(li, '.entry-time')),
      place: text(first(li, '.place-track')),
      text: text(first(li, '.entry-body > p')) || text(first(li, '.entry-body p')),
    }));
  }

  function parseActions(root) {
    const out = {};
    root.querySelectorAll('a[href*="/mybrt/fmp/login"]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/actionType=([A-Z_]+)/);
      const key = m ? m[1] : href;
      if (!out[key]) out[key] = { label: text(a), href: a.href || href };
    });
    return out;
  }

  /* ------------------------------------------------------------------ main */

  function parseParcel(root, url) {
    const address = parseDelivery(root);
    const info = parseShipmentInfo(root);
    const sender = parseSender(root, info);
    const events = parseTimeline(root);

    const statusBox = first(root, '.parcelStatusBox');
    const statusText = text(first(statusBox || root, '.status-text p')) || text(first(root, '.status-text p'));

    const progressEl = first(root, '.white-box.deliveryStatus .progressbar') || first(root, '.deliveryStatus .progressbar');
    const step = progressEl ? Number((String(progressEl.className).match(/progress_(\d+)/) || [])[1] || 0) : 0;

    const iconEl = first(root, '.parcelStatusBox .status-icon');
    const icon = iconEl ? clean(String(iconEl.className).replace('status-icon', '')) : '';

    const code = text(first(root, '.parcelSender .parcelNumber')) || codeFromUrl(url);

    return {
      ok: true,
      code: code,
      sender: sender.name,
      status: { text: statusText, step: step, icon: icon },
      address: address,
      shipment: {
        number: info['Numero spedizione BRT'] || '',
        brtCode: info['BRTcode'] || '',
        reference: info['Riferimento mittente'] || '',
        senderName: sender.name,
        senderAddress: sender.addressLines.join(', '),
        raw: info,
      },
      events: events,
      actions: parseActions(root),
      url: url || '',
      scrapedAt: new Date().toISOString(),
    };
  }

  global.BRTParse = {
    clean: clean,
    text: text,
    decodeCfEmail: decodeCfEmail,
    codeFromUrl: codeFromUrl,
    isDetailsPage: isDetailsPage,
    isNotAssociated: isNotAssociated,
    pageMessage: pageMessage,
    parseProtection: parseProtection,
    parseSearchForm: parseSearchForm,
    setInputValue: setInputValue,
    submitForm: submitForm,
    parseParcel: parseParcel,
  };
})(typeof window !== 'undefined' ? window : globalThis);
