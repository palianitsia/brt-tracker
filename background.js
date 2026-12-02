/*
 * BRT Tracker - service worker
 *
 * Apre una scheda (in background) sulla pagina "my-parcels/incoming" del codice
 * richiesto, aspetta che il content script estragga i dati, salva tutto in
 * chrome.storage.local e chiude la scheda. Nessuna richiesta HTTP forgiata:
 * cookie, CSRF e Turnstile restano quelli di una navigazione reale.
 */

const STORE = 'brtState';
const PAGE = 'https://www.mybrt.it/it/mybrt/my-parcels/incoming?parcelNumber=';
const BADGE_COLOR = '#d81e05';

const DEFAULTS = {
  v: 1,
  shipments: {},
  caps: {},
  jobs: {},
  queue: [],
  settings: { notify: true, autoRefreshMin: 0 },
};

/* ------------------------------------------------------------------ storage */

async function load() {
  const raw = await chrome.storage.local.get(STORE);
  const s = raw[STORE] || {};
  return {
    ...DEFAULTS,
    ...s,
    shipments: s.shipments || {},
    caps: s.caps || {},
    jobs: s.jobs || {},
    queue: s.queue || [],
    settings: { ...DEFAULTS.settings, ...(s.settings || {}) },
  };
}

async function save(state) {
  await chrome.storage.local.set({ [STORE]: state });
}

function broadcast() {
  chrome.runtime.sendMessage({ type: 'BRT_STATE_CHANGED' }).catch(() => {});
}

/* -------------------------------------------------------------------- utils */

function eventKey(data) {
  if (!data) return '';
  const e = data.events && data.events[0];
  if (e) return [e.date, e.time, e.text].join(' | ');
  return (data.status && data.status.text) || '';
}

function shortStatus(data) {
  const e = data && data.events && data.events[0];
  if (e) return `${e.date} ${e.time} · ${e.text}`;
  return (data && data.status && data.status.text) || 'Aggiornamento disponibile';
}

/**
 * Lo stesso pacco può comparire con tre codici: quello inserito dall'utente,
 * quello restituito da myBRT (redirect) e il "Numero spedizione BRT". Il CAP
 * va cercato e salvato su tutti, altrimenti popup e scheda non si parlano.
 */
function relatedCodes(state, code) {
  const out = new Set();
  if (!code) return out;
  out.add(code);

  const own = state.shipments[code];
  if (own && own.data) {
    if (own.data.code) out.add(own.data.code);
    if (own.data.shipment && own.data.shipment.brtCode) out.add(own.data.shipment.brtCode);
  }

  Object.keys(state.shipments).forEach((key) => {
    const d = state.shipments[key].data;
    if (!d) return;
    const brt = d.shipment && d.shipment.brtCode;
    if (d.code === code || brt === code) {
      out.add(key);
      if (d.code) out.add(d.code);
      if (brt) out.add(brt);
    }
  });
  return out;
}

function findJob(state, codes) {
  return Object.entries(state.jobs).find(([, job]) => codes.has(job.code)) || null;
}

function updateBadge(state) {
  const unseen = Object.values(state.shipments).reduce((n, s) => n + (s.unseen || 0), 0);
  chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR }).catch(() => {});
  chrome.action.setBadgeText({ text: unseen ? String(unseen) : '' }).catch(() => {});
}

function notifyUser(code, data) {
  chrome.notifications
    .create(`brt-${code}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: `BRT ${code}`,
      message: shortStatus(data),
      priority: 1,
    })
    .catch(() => {});
}

function notifyProblem(code, message) {
  chrome.notifications
    .create(`brt-problem-${code}`, {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: `BRT ${code}`,
      message: message,
      priority: 2,
    })
    .catch(() => {});
}

/* --------------------------------------------------------------------- jobs */

async function startJob(code, opts) {
  opts = opts || {};
  code = String(code || '').trim();
  if (!/^[A-Za-z0-9-]{6,35}$/.test(code)) return { ok: false, error: 'Codice non valido' };

  let state = await load();
  const pending = Object.entries(state.jobs).find(([, job]) => job.code === code);
  if (pending) return { ok: true, already: true, tabId: Number(pending[0]) };

  const tab = await chrome.tabs.create({ url: PAGE + encodeURIComponent(code), active: false });

  state = await load();
  const existing = state.shipments[code] || {
    code: code,
    addedAt: Date.now(),
    updatedAt: 0,
    data: null,
    unseen: 0,
  };
  existing.refreshing = Date.now();
  existing.lastError = '';
  state.shipments[code] = existing;
  state.jobs[String(tab.id)] = { code: code, startedAt: Date.now(), reason: opts.reason || 'manual' };
  await save(state);
  broadcast();
  updateBadge(state);
  return { ok: true, tabId: tab.id };
}

async function pumpQueue() {
  let state = await load();
  if (Object.keys(state.jobs).length > 0) return;
  const next = state.queue.shift();
  if (!next) return;
  await save(state);
  await startJob(next, { reason: 'queue' });
}

async function finishJob(tabId, code, mutate) {
  const state = await load();
  const job = tabId != null ? state.jobs[String(tabId)] : null;
  if (tabId != null) delete state.jobs[String(tabId)];
  if (code) mutate(state, state.shipments[code] || null, job);
  await save(state);
  updateBadge(state);
  broadcast();
  // Chiudi la scheda solo se l'ha aperta l'estensione: mai quella dell'utente.
  if (job && tabId != null) {
    try {
      await chrome.tabs.remove(tabId);
    } catch (e) {
      /* scheda già chiusa */
    }
  }
  pumpQueue();
}

async function onData(tabId, payload) {
  if (!payload || !payload.code) return;
  const state = await load();
  const job = tabId != null ? state.jobs[String(tabId)] : null;
  const code = (job && job.code) || payload.code;

  // Dati letti mentre l'utente navigava per conto suo: non aggiungere nulla di nascosto.
  if (!job && !state.shipments[code]) return;

  const prev = state.shipments[code] || null;
  const prevKey = prev && prev.data ? eventKey(prev.data) : '';
  const newKey = eventKey(payload);
  const hadData = !!(prev && prev.data);
  const changed = hadData && prevKey !== newKey;

  await finishJob(tabId, code, (s, ship) => {
    const base = ship || { code: code, addedAt: Date.now() };
    base.code = code;
    base.data = payload;
    base.updatedAt = Date.now();
    base.refreshing = 0;
    base.lastError = '';
    base.lastManual = '';
    base.unseen = hadData ? (base.unseen || 0) + (changed ? 1 : 0) : 0;
    s.shipments[code] = base;
  });

  if (changed) {
    const s = await load();
    if (s.settings.notify) notifyUser(code, payload);
  }
}

async function onError(tabId, code, message) {
  const state = await load();
  const job = tabId != null ? state.jobs[String(tabId)] : null;
  const realCode = (job && job.code) || code || '';
  await finishJob(tabId, realCode, (s, ship) => {
    if (!ship) return;
    ship.refreshing = 0;
    ship.lastError = message || 'Errore';
    s.shipments[realCode] = ship;
  });
  if (realCode) {
    const s = await load();
    if (s.settings.notify) notifyProblem(realCode, message || 'Errore di lettura');
  }
}

async function onManual(tabId, reason) {
  const state = await load();
  const job = tabId != null ? state.jobs[String(tabId)] : null;
  if (!job) return;
  job.manual = reason;
  job.manualAt = Date.now();
  const ship = state.shipments[job.code];
  if (ship) {
    ship.lastError = '';
    ship.lastManual = reason;
    ship.refreshing = 0;
  }
  await save(state);
  broadcast();

  if (state.settings.notify) {
    const messages = {
      cap: 'Serve il CAP di consegna: la scheda myBRT è aperta, inseriscilo una volta.',
      search: 'myBRT non ha ancora associato la spedizione: conferma il codice nella scheda aperta.',
      turnstile: 'Cloudflare chiede una verifica: completa la scheda myBRT aperta.',
      challenge: 'Cloudflare chiede una verifica: completa la scheda myBRT aperta.',
    };
    notifyProblem(job.code, messages[reason] || 'Serve una verifica manuale: la scheda myBRT è aperta.');
  }
}

/* ------------------------------------------------------------------ actions */

async function removeShipment(code) {
  const state = await load();
  delete state.shipments[code];
  for (const [tabId, job] of Object.entries(state.jobs)) {
    if (job.code === code) {
      delete state.jobs[tabId];
      try {
        await chrome.tabs.remove(Number(tabId));
      } catch (e) {
        /* niente */
      }
    }
  }
  await save(state);
  updateBadge(state);
  broadcast();
}

async function markSeen() {
  const state = await load();
  Object.values(state.shipments).forEach((s) => {
    s.unseen = 0;
  });
  await save(state);
  updateBadge(state);
}

async function refreshAll() {
  const state = await load();
  const busy = new Set(Object.values(state.jobs).map((j) => j.code));
  const codes = Object.keys(state.shipments).filter((c) => !busy.has(c));
  state.queue = codes;
  await save(state);
  pumpQueue();
  return { queued: codes.length };
}

async function applyAlarm(state) {
  await chrome.alarms.clear('brt-auto');
  const min = Number(state.settings.autoRefreshMin) || 0;
  if (min >= 15) {
    chrome.alarms.create('brt-auto', { delayInMinutes: 1, periodInMinutes: min });
  }
}

/* ----------------------------------------------------------------- messaging */

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  const type = msg && msg.type;
  if (!type) return;

  if (type === 'BRT_DATA') {
    onData(sender.tab && sender.tab.id, msg.payload).then(() => respond({ ok: true }));
    return true;
  }
  if (type === 'BRT_ERROR') {
    onError(sender.tab && sender.tab.id, msg.code, msg.message).then(() => respond({ ok: true }));
    return true;
  }
  if (type === 'BRT_MANUAL') {
    onManual(sender.tab && sender.tab.id, msg.reason).then(() => respond({ ok: true }));
    return true;
  }
  if (type === 'BRT_GET_CAP') {
    load().then((s) => {
      const codes = relatedCodes(s, msg.code);
      const job = sender.tab ? s.jobs[String(sender.tab.id)] : null;
      if (job) {
        codes.add(job.code);
        relatedCodes(s, job.code).forEach((c) => codes.add(c));
      }
      let cap = '';
      for (const c of codes) {
        if (s.caps[c]) {
          cap = s.caps[c];
          break;
        }
      }
      respond({ cap: cap });
    });
    return true;
  }
  if (type === 'BRT_SAVE_CAP') {
    load().then(async (s) => {
      if (msg.code) {
        const cap = String(msg.cap || '').trim();
        const codes = relatedCodes(s, msg.code);
        if (sender.tab && s.jobs[String(sender.tab.id)]) {
          const jobCode = s.jobs[String(sender.tab.id)].code;
          codes.add(jobCode);
          relatedCodes(s, jobCode).forEach((c) => codes.add(c));
        }
        codes.forEach((c) => {
          if (cap) s.caps[c] = cap;
          else delete s.caps[c];
        });
        await save(s);
      }
      respond({ ok: true });
    });
    return true;
  }
  if (type === 'SUBMIT_CAP') {
    load().then(async (s) => {
      const code = msg.code;
      const cap = String(msg.cap || '').trim();
      if (!code || !cap) return respond({ ok: false, error: 'CAP non valido' });

      const codes = relatedCodes(s, code);
      codes.forEach((c) => {
        s.caps[c] = cap;
      });

      const jobEntry = findJob(s, codes);
      const ship = s.shipments[code] || (jobEntry && s.shipments[jobEntry[1].code]);
      if (ship) {
        ship.lastManual = '';
        ship.lastError = '';
        ship.refreshing = Date.now();
        ship.capSentAt = Date.now();
      }
      await save(s);
      broadcast();
      respond({ ok: true });

      if (jobEntry) {
        // Ricarica la scheda in background: il content script riparte con il CAP già
        // salvato (funziona anche se aveva smesso di aspettare).
        try {
          await chrome.tabs.reload(Number(jobEntry[0]));
        } catch (e) {
          /* scheda sparita */
        }
      } else {
        startJob(code, { reason: 'cap' });
      }
    });
    return true;
  }
  if (type === 'CLEAR_ALL') {
    load().then(async (s) => {
      for (const tabId of Object.keys(s.jobs)) {
        try {
          await chrome.tabs.remove(Number(tabId));
        } catch (e) {
          /* niente */
        }
      }
      await save({ v: 1, shipments: {}, caps: {}, jobs: {}, queue: [], settings: s.settings });
      updateBadge({ shipments: {} });
      broadcast();
      respond({ ok: true });
    });
    return true;
  }
  if (type === 'TRACK') {
    startJob(msg.code, msg).then(respond);
    return true;
  }
  if (type === 'REFRESH_ALL') {
    refreshAll().then(respond);
    return true;
  }
  if (type === 'REMOVE') {
    removeShipment(msg.code).then(() => respond({ ok: true }));
    return true;
  }
  if (type === 'MARK_SEEN') {
    markSeen().then(() => respond({ ok: true }));
    return true;
  }
  if (type === 'SETTINGS') {
    load().then(async (s) => {
      s.settings = { ...s.settings, ...(msg.settings || {}) };
      await save(s);
      await applyAlarm(s);
      updateBadge(s);
      broadcast();
      respond({ ok: true, settings: s.settings });
    });
    return true;
  }
  if (type === 'STATE') {
    load().then((s) => respond(s));
    return true;
  }
  if (type === 'OPEN') {
    chrome.tabs.create({ url: msg.url });
    return;
  }
  if (type === 'FOCUS_TAB') {
    chrome.tabs
      .update(Number(msg.tabId), { active: true })
      .then((tab) => chrome.windows.update(tab.windowId, { focused: true }))
      .catch(() => {});
    return;
  }
});

/* ------------------------------------------------------------------- events */

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await load();
  const job = state.jobs[String(tabId)];
  if (!job) return;
  delete state.jobs[String(tabId)];
  const ship = state.shipments[job.code];
  if (ship) {
    ship.refreshing = 0;
    if (!ship.lastError) ship.lastError = 'Scheda chiusa prima del completamento';
  }
  await save(state);
  broadcast();
  pumpQueue();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'brt-auto') {
    const state = await load();
    if (Object.keys(state.jobs).length > 0) return;
    const list = Object.values(state.shipments).sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    if (!list.length) return;
    await startJob(list[0].code, { reason: 'auto' });
    return;
  }
  if (alarm.name === 'brt-sweep') {
    const state = await load();
    let dirty = false;
    for (const [tabId, job] of Object.entries(state.jobs)) {
      if (job.manual) continue;
      if (Date.now() - job.startedAt < 5 * 60 * 1000) continue;
      delete state.jobs[tabId];
      const ship = state.shipments[job.code];
      if (ship) {
        ship.refreshing = 0;
        ship.lastError = 'Tempo scaduto: myBRT non ha risposto';
      }
      dirty = true;
      try {
        await chrome.tabs.remove(Number(tabId));
      } catch (e) {
        /* niente */
      }
    }
    if (dirty) {
      await save(state);
      broadcast();
      updateBadge(state);
    }
    pumpQueue();
  }
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await load();
  for (const [tabId, job] of Object.entries(state.jobs)) {
    try {
      await chrome.tabs.get(Number(tabId));
    } catch (e) {
      delete state.jobs[tabId];
      const ship = state.shipments[job.code];
      if (ship) ship.refreshing = 0;
    }
  }
  await save(state);
  updateBadge(state);
  await applyAlarm(state);
  chrome.alarms.create('brt-sweep', { delayInMinutes: 1, periodInMinutes: 1 });
});

chrome.runtime.onInstalled.addListener(async () => {
  const state = await load();
  // Dopo un aggiornamento/ricarica dell'estensione le schede possono essere morte.
  for (const [tabId, job] of Object.entries(state.jobs)) {
    try {
      await chrome.tabs.get(Number(tabId));
    } catch (e) {
      delete state.jobs[tabId];
      const ship = state.shipments[job.code];
      if (ship) ship.refreshing = 0;
    }
  }
  await save(state);
  await applyAlarm(state);
  updateBadge(state);
  chrome.alarms.create('brt-sweep', { delayInMinutes: 1, periodInMinutes: 1 });
});

load().then((s) => {
  updateBadge(s);
  applyAlarm(s);
});
