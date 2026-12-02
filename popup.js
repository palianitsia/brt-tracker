/* BRT Tracker - popup */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const api = (msg) => chrome.runtime.sendMessage(msg).catch(() => null);

  const view = { name: 'list', code: null };
  const pendingRemove = new Set();

  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let state = null;

  /* --------------------------------------------------------------- formatting */

  function timeAgo(ts) {
    if (!ts) return '';
    const diff = Date.now() - ts;
    const min = Math.round(diff / 60000);
    if (min < 1) return 'ora';
    if (min < 60) return `${min} min`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h} h`;
    const d = Math.round(h / 24);
    return `${d} g`;
  }

  function stamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d)) return '';
    return d.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function steps(step) {
    return `<span class="steps">${[1, 2, 3, 4, 5]
      .map((i) => `<i class="${i <= step ? 'on' : ''}"></i>`)
      .join('')}</span>`;
  }

  function isDelivered(data) {
    const t = ((data && data.status && data.status.text) || '').toLowerCase();
    if (/non consegnat|tentativo|giacenza/.test(t)) return false;
    return /consegnat/.test(t) || (data && data.status && data.status.step >= 5);
  }

  function openUrl(code) {
    return `https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=${encodeURIComponent(code)}`;
  }

  /* -------------------------------------------------------------------- list */

  function shipments() {
    return Object.values((state && state.shipments) || {}).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function renderList() {
    const list = $('#list');
    const empty = $('#empty');
    const items = shipments();

    empty.hidden = items.length > 0;
    list.innerHTML = items
      .map((s) => {
        const d = s.data;
        const tone = d ? (isDelivered(d) ? 'done' : '') : 'dim';
        const status = d
          ? (d.events && d.events[0] && d.events[0].text) || d.status.text || 'Stato non disponibile'
          : s.lastError || 'Mai letto';
        const meta = [d && d.sender, d && d.shipment && d.shipment.number].filter(Boolean).join(' · ');
        const busy = s.refreshing ? '<span class="spin"></span>' : '';
        const flag = s.lastManual
          ? `<span class="item-flag">serve una verifica su myBRT</span>`
          : s.lastError
            ? `<span class="item-flag">${esc(s.lastError)}</span>`
            : '';
        return `<li class="item">
          <button class="item-main" data-code="${esc(s.code)}">
            <div class="item-top">
              <span class="code">${esc(s.code)}</span>
              <span class="when">${busy}${esc(timeAgo(s.updatedAt))}</span>
            </div>
            <div class="item-status"><span class="dot ${tone}"></span><span>${esc(status)}</span></div>
            ${meta ? `<div class="item-meta">${esc(meta)}</div>` : ''}
            ${flag}
          </button>
        </li>`;
      })
      .join('');
  }

  /* ------------------------------------------------------------------ detail */

  function renderDetail() {
    const s = (state && state.shipments[view.code]) || null;
    const host = $('#view-detail');
    if (!s) {
      view.name = 'list';
      return render();
    }

    const d = s.data;
    const tabEntry = Object.entries((state && state.jobs) || {}).find(([, j]) => j.code === s.code);
    const tabId = tabEntry ? tabEntry[0] : null;
    const reasons = {
      cap: 'Inserisci il CAP nel riquadro qui sopra: lo invio io a myBRT e lo salvo.',
      search: 'Conferma il codice nella scheda: myBRT deve associare la spedizione alla tua sessione.',
      turnstile: 'Completa il controllo Cloudflare e la lettura ripartirà da sola.',
      challenge: 'Completa il controllo Cloudflare e la lettura ripartirà da sola.',
    };
    const banner = s.lastManual
      ? `<div class="banner">myBRT chiede una verifica: la scheda è aperta in background.
           ${esc(reasons[s.lastManual] || 'Completa la verifica nella scheda aperta.')}
           ${tabId ? `<button class="linkish" data-act="focus" data-tab="${esc(tabId)}">Vai alla scheda</button>` : ''}
         </div>`
      : s.lastError
        ? `<div class="banner err">${esc(s.lastError)}</div>`
        : '';

    const a = (d && d.address) || {};
    const sh = (d && d.shipment) || {};
    const events = (d && d.events) || [];

    const addressCard = a.addressLine || a.name
      ? `<div class="card">
           <h2>Consegna</h2>
           ${a.name ? `<p class="strong">${esc(a.name)}</p>` : ''}
           ${a.addressLine ? `<p>${esc(a.addressLine)}</p>` : ''}
           ${a.phone ? `<p><a href="tel:${esc(a.phone)}">${esc(a.phone)}</a></p>` : ''}
           ${a.email ? `<p><a href="mailto:${esc(a.email)}">${esc(a.email)}</a></p>` : ''}
         </div>`
      : '';

    const infoCard = sh.number || sh.brtCode
      ? `<div class="card">
           <h2>Spedizione</h2>
           <dl>
             ${sh.number ? `<dt>N. spedizione</dt><dd>${esc(sh.number)}</dd>` : ''}
             ${sh.brtCode ? `<dt>BRTcode</dt><dd>${esc(sh.brtCode)}</dd>` : ''}
             ${sh.reference ? `<dt>Riferimento</dt><dd>${esc(sh.reference)}</dd>` : ''}
             ${sh.senderName ? `<dt>Mittente</dt><dd>${esc(sh.senderName)}</dd>` : ''}
             ${sh.senderAddress ? `<dt>Indirizzo mittente</dt><dd>${esc(sh.senderAddress)}</dd>` : ''}
           </dl>
         </div>`
      : '';

    const timeline = events.length
      ? `<div class="card">
           <h2>Tracciamento</h2>
           <ol class="timeline">
             ${events
               .map(
                 (e) => `<li>
                   <div class="t-when">${esc(e.date)}${e.time ? ' · ' + esc(e.time) : ''}</div>
                   ${e.place ? `<div class="t-place">${esc(e.place)}</div>` : ''}
                   <p>${esc(e.text)}</p>
                 </li>`
               )
               .join('')}
           </ol>
         </div>`
      : '';

    const statusCard = d
      ? `<div class="card">
           <div class="item-top">
             <span class="code">${esc(s.code)}</span>
             <span class="when">${s.refreshing ? '<span class="spin"></span>' : ''}${esc(timeAgo(s.updatedAt))}</span>
           </div>
           <p class="status-text">${esc(d.status.text || 'Stato non disponibile')}</p>
           ${steps(d.status.step || 0)}
           ${d.sender ? `<p class="muted small">Da ${esc(d.sender)}</p>` : ''}
         </div>`
      : '';

    const capInfo =
      s.capSentAt && s.refreshing
        ? `<p class="muted small">CAP inviato alle ${esc(
            new Date(s.capSentAt).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })
          )}, attendo myBRT…</p>`
        : '';

    host.innerHTML = `
      <button class="back" id="back">← Indietro</button>
      ${banner}
      ${statusCard}
      ${capInfo}
      ${addressCard}
      ${infoCard}
      ${timeline}
      <div class="actions">
        <button data-act="refresh">Aggiorna</button>
        <button data-act="open">Apri su myBRT</button>
        <button class="del" data-act="remove">${pendingRemove.has(s.code) ? 'Confermi?' : 'Rimuovi'}</button>
      </div>
      ${d ? `<p class="muted small">Letto il ${esc(stamp(d.scrapedAt))}</p>` : ''}
    `;
  }

  /* ---------------------------------------------------------------- settings */

  function renderSettings() {
    const st = (state && state.settings) || {};
    $('#set-notify').checked = !!st.notify;
    $('#set-auto').value = String(st.autoRefreshMin || 0);

    const caps = (state && state.caps) || {};
    const codes = Object.keys(caps);
    $('#caps').innerHTML = codes.length
      ? codes
          .map(
            (c) => `<li><span>${esc(c)} → CAP ${esc(caps[c])}</span>
              <button class="copy" data-cap="${esc(c)}" title="Dimentica questo CAP">×</button></li>`
          )
          .join('')
      : '<li class="muted">Nessun CAP salvato</li>';
  }

  /* ------------------------------------------------------------------ render */

  function render() {
    $('#view-list').hidden = view.name !== 'list';
    $('#view-detail').hidden = view.name !== 'detail';
    $('#view-settings').hidden = view.name !== 'settings';

    if (view.name === 'detail') renderDetail();
    if (view.name === 'settings') renderSettings();
    if (view.name === 'list') renderList();

    const jobs = Object.keys((state && state.jobs) || {}).length;
    const foot = $('#foot-status');
    if (jobs) foot.innerHTML = `<span class="spin"></span>Lettura in corso (${jobs})`;
    else if (view.name !== 'settings') foot.textContent = 'Dati solo in locale · BRT Tracker 1.0.3';
    else foot.textContent = '';
  }

  async function reload() {
    state = await api({ type: 'STATE' });
    if (!state) return;
    if (view.name === 'detail' && !state.shipments[view.code]) view.name = 'list';
    render();
    checkCapPrompt();
  }

  /* ------------------------------------------------------------------- CAP */

  const capPrompt = { code: null, dismissed: new Set(), busy: false };

  function capCandidate() {
    return (
      Object.values((state && state.shipments) || {}).find(
        (s) => s.lastManual === 'cap' && !capPrompt.dismissed.has(s.code)
      ) || null
    );
  }

  function hideCap() {
    $('#cap-overlay').hidden = true;
    capPrompt.code = null;
    capPrompt.busy = false;
  }

  function checkCapPrompt() {
    if (capPrompt.busy) return;

    // Se una spedizione non è più in attesa di CAP, il codice può tornare proponibile.
    for (const code of Array.from(capPrompt.dismissed)) {
      const s = state.shipments[code];
      if (!s || s.lastManual !== 'cap') capPrompt.dismissed.delete(code);
    }

    const ship = capCandidate();
    if (!ship) {
      if (capPrompt.code) hideCap();
      return;
    }
    if (capPrompt.code === ship.code && !$('#cap-overlay').hidden) return;

    capPrompt.code = ship.code;
    $('#cap-code').textContent = ship.code;
    $('#cap-input').value = '';
    $('#cap-error').hidden = true;
    $('#cap-overlay').hidden = false;
    setTimeout(() => $('#cap-input').focus(), 50);
  }

  $('#cap-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = capPrompt.code;
    const cap = $('#cap-input').value.trim();
    const err = $('#cap-error');

    if (!/^[A-Za-z0-9]{3,10}$/.test(cap)) {
      err.textContent = 'Inserisci un CAP valido (3-10 caratteri, es. 00183).';
      err.hidden = false;
      return;
    }

    err.hidden = true;
    capPrompt.dismissed.add(code);
    capPrompt.busy = true;
    $('#cap-overlay').hidden = true;
    capPrompt.code = null;
    await api({ type: 'SUBMIT_CAP', code: code, cap: cap });
    await reload();
    capPrompt.busy = false;
  });

  $('#cap-cancel').addEventListener('click', () => {
    if (capPrompt.code) capPrompt.dismissed.add(capPrompt.code);
    hideCap();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#cap-overlay').hidden) {
      if (capPrompt.code) capPrompt.dismissed.add(capPrompt.code);
      hideCap();
    }
  });

  /* ---------------------------------------------------------------- handlers */

  async function add(code) {
    const clean = String(code || '').replace(/\s+/g, '');
    const err = $('#add-error');
    if (!/^[A-Za-z0-9-]{6,35}$/.test(clean)) {
      err.textContent = 'Inserisci un BRTcode valido (almeno 6 caratteri, solo lettere e numeri).';
      err.hidden = false;
      return;
    }
    err.hidden = true;
    $('#code-input').value = '';
    const res = await api({ type: 'TRACK', code: clean });
    if (res && res.ok === false) {
      err.textContent = res.error || 'Impossibile avviare la lettura.';
      err.hidden = false;
      return;
    }
    view.name = 'list';
    await reload();
  }

  $('#add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    add($('#code-input').value);
  });

  $('#list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-code]');
    if (!btn) return;
    view.name = 'detail';
    view.code = btn.getAttribute('data-code');
    render();
    window.scrollTo(0, 0);
  });

  $('#view-detail').addEventListener('click', async (e) => {
    const code = view.code;
    if (e.target.closest('#back')) {
      view.name = 'list';
      render();
      return;
    }
    const act = e.target.closest('[data-act]');
    if (!act) return;
    const what = act.getAttribute('data-act');

    if (what === 'refresh') await api({ type: 'TRACK', code: code });
    if (what === 'open') await api({ type: 'OPEN', url: openUrl(code) });
    if (what === 'focus') {
      await api({ type: 'FOCUS_TAB', tabId: act.getAttribute('data-tab') });
      return;
    }
    if (what === 'remove') {
      if (!pendingRemove.has(code)) {
        pendingRemove.add(code);
        render();
        return;
      }
      pendingRemove.delete(code);
      await api({ type: 'REMOVE', code: code });
      view.name = 'list';
    }
    await reload();
  });

  $('#refresh-all').addEventListener('click', async () => {
    await api({ type: 'REFRESH_ALL' });
    await reload();
  });

  $('#open-settings').addEventListener('click', () => {
    view.name = view.name === 'settings' ? 'list' : 'settings';
    render();
  });

  $('#set-notify').addEventListener('change', async (e) => {
    await api({ type: 'SETTINGS', settings: { notify: e.target.checked } });
    await reload();
  });

  $('#set-auto').addEventListener('change', async (e) => {
    await api({ type: 'SETTINGS', settings: { autoRefreshMin: Number(e.target.value) } });
    await reload();
  });

  $('#caps').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-cap]');
    if (!btn) return;
    await api({ type: 'BRT_SAVE_CAP', code: btn.getAttribute('data-cap'), cap: '' });
    await reload();
  });

  $('#clear-all').addEventListener('click', async (e) => {
    const btn = e.target;
    if (btn.dataset.armed !== '1') {
      btn.dataset.armed = '1';
      btn.textContent = 'Confermi la cancellazione?';
      return;
    }
    await api({ type: 'CLEAR_ALL' });
    btn.dataset.armed = '0';
    btn.textContent = 'Cancella tutti i dati';
    view.name = 'list';
    await reload();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'BRT_STATE_CHANGED') reload();
  });

  /* ------------------------------------------------------------------- start */

  (async function boot() {
    await api({ type: 'MARK_SEEN' });
    await reload();
    $('#code-input').focus();
  })();
})();
