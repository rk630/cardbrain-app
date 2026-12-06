// CardBrain v1 PWA. Scoring is local (engine.js); the backend is only synced in the background.
// The /exec URL and token live in localStorage on this device only and are only ever sent in a POST body.

import * as E from './engine.js';
import { makeDemoState } from './demo-data.js';

const LS = { url: 'cb.execUrl', token: 'cb.token', demo: 'cb.demo', config: 'cb.localConfig', cycleClose: 'cb.lastCycleClose', paid: 'cb.paidStatements' };
const DUE_SOON_DAYS = 7;
const paidSet = () => new Set(JSON.parse(localStorage.getItem(LS.paid) || '[]'));
const STALE_MIN = 30;
const SYNC_EVERY_MS = 5 * 60000;

const EXTRA_TILES = [
  { id: 'cleartrip', label: 'Cleartrip', merchant: 'Cleartrip', category: 'travel', mode: 'online' },
  { id: 'bms', label: 'BookMyShow', merchant: 'BookMyShow', category: 'movies', mode: 'online' },
  { id: 'district', label: 'District', merchant: 'District', category: 'movies', mode: 'online' },
  { id: 'grocery_store', label: 'Grocery store', merchant: 'DMart', category: 'groceries', mode: 'pos' },
  { id: 'restaurant', label: 'Restaurant', merchant: 'Restaurant', category: 'dining', mode: 'pos' },
  { id: 'eazydiner', label: 'EazyDiner', merchant: 'EazyDiner', category: 'dining', mode: 'online' },
  { id: 'telecom', label: 'Recharge', merchant: 'Airtel', category: 'telecom', mode: 'online' },
  { id: 'insurance', label: 'Insurance', merchant: 'PolicyBazaar', category: 'insurance', mode: 'online' },
  { id: 'fuel', label: 'Fuel', merchant: 'Fuel', category: 'fuel', mode: 'pos' },
  { id: 'rent', label: 'Rent', merchant: 'Rent', category: 'rent', mode: 'online' },
  { id: 'jewellery', label: 'Jewellery', merchant: 'Jeweller', category: 'jewellery', mode: 'pos' },
  { id: 'forex', label: 'Forex / SaaS', merchant: 'Foreign merchant', category: 'other', mode: 'online', forex: true },
  { id: 'other_online', label: 'Other online', merchant: 'Online store', category: 'shopping', mode: 'online' },
  { id: 'other_store', label: 'Other store', merchant: 'Store', category: 'shopping', mode: 'pos' },
];
const ALL_TILES = [...E.NOW_TILES, ...EXTRA_TILES];
const MODES = [
  ['online', 'Online'],
  ['pos', 'Card in hand'],
  ['qr', 'Phone QR only'],
];

const app = {
  baseRules: null, // rules.json as served (placeholders in the public build)
  rules: null, // baseRules + the private profile from the backend
  state: emptyState(),
  queue: [],
  tab: 'now',
  wizard: null,
  syncing: false,
  lastError: null,
  backfill: null,
};

// ------------------------------------------------------------------ storage

const idb = (() => {
  let dbp;
  const open = () =>
    (dbp ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('cardbrain', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
  const run = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction('kv', mode);
      const req = fn(t.objectStore('kv'));
      t.oncomplete = () => resolve(req?.result);
      t.onerror = () => reject(t.error);
    });
  };
  return {
    get: (k) => run('readonly', (s) => s.get(k)),
    set: (k, v) => run('readwrite', (s) => s.put(v, k)),
    del: (k) => run('readwrite', (s) => s.delete(k)),
  };
})();

function emptyState() {
  return { txns: [], benefits: [], cycles: [], monthly: [], merchantRules: [], config: {}, inbox: { unparsedCount: 0 }, serverTime: null, lastIngestAt: null };
}

const isDemo = () => localStorage.getItem(LS.demo) === '1';
const isConfigured = () => !!(localStorage.getItem(LS.url) && localStorage.getItem(LS.token));
const stateKey = () => (isDemo() ? 'state:demo' : 'state:live');
const localConfig = () => JSON.parse(localStorage.getItem(LS.config) || '{}');

async function saveState() {
  await idb.set(stateKey(), app.state);
}
async function saveQueue() {
  await idb.set('queue', app.queue);
}

/**
 * Rulebook the engine sees. Demo mode uses rules.json as served (placeholders in the public build);
 * a connected device overlays the personal profile (card numbers, limits, statement days) from the backend.
 */
let rulesFor = null;
function refreshRules() {
  const profile = isDemo() ? null : app.state?.profile || null;
  if (rulesFor && rulesFor.base === app.baseRules && rulesFor.profile === profile) return;
  app.rules = E.applyProfile(app.baseRules, profile);
  rulesFor = { base: app.baseRules, profile };
}
const smLast4 = () => E.accountById(app.rules, 'AXIS_SM')?.last4[0] ?? '';

/** State the engine sees: server config overlaid with this device's unsynced edits. */
function engineState() {
  return { ...app.state, config: { ...(app.state.config || {}), ...localConfig() } };
}
const opts = (extra = {}) => ({ now: new Date(), ...extra });

// ------------------------------------------------------------------ helpers

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (p, o = {}) => E.formatINR(p, { decimals: Math.abs(p) < 100000 && p % 100 !== 0 ? 2 : 0, ...o });
const pctTxt = (f) => `${(f * 100).toFixed(f !== 0 && Math.abs(f) < 0.1 ? 2 : 1)}%`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12));
const clamp01 = (x) => Math.max(0, Math.min(1, x || 0));
const bar = (frac, cls = '', pendingFrac = 0) =>
  `<div class="meter ${cls}"><i style="width:${(clamp01(frac) * 100).toFixed(1)}%"></i>${
    pendingFrac > 0 ? `<span class="pending" style="left:${(clamp01(frac) * 100).toFixed(1)}%;width:${(clamp01(pendingFrac) * 100).toFixed(1)}%"></span>` : ''
  }</div>`;
const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const fmtDateTime = (iso) => new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
const ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
};
/** Keypad text with Indian grouping, keeping a trailing '.' or partial decimals while typing. */
const groupAmount = (s) => {
  if (!s) return '0';
  const [int, frac] = s.split('.');
  const n = Number(int || '0').toLocaleString('en-IN');
  return frac === undefined ? n : `${n}.${frac}`;
};
const fmtYmd = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
};
const dueText = (days) => (days < 0 ? `${-days}d overdue` : days === 0 ? 'due today' : days === 1 ? 'due tomorrow' : `in ${days} days`);
const ordinal = (n) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;
const accountName = (id) => E.accountById(app.rules, id)?.short || id;
const currencyLabel = (c) => app.rules.currencyLabels?.[c] || c;

let toastTimer;
function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2600);
}

// ------------------------------------------------------------------ backend

async function api(action, payload = {}) {
  const url = localStorage.getItem(LS.url);
  const token = localStorage.getItem(LS.token);
  if (!url || !token) throw new Error('Backend not configured');
  // text/plain keeps this a "simple" request: no CORS preflight, which Apps Script cannot answer.
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ token, action, ...payload }),
    redirect: 'follow',
    cache: 'no-store',
    credentials: 'omit',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (!j.ok) throw new Error(j.error || 'Request failed');
  return j;
}

function enqueue(action, payload) {
  if (isDemo()) return;
  app.queue.push({ id: uuid(), action, payload, at: new Date().toISOString() });
  saveQueue();
}

async function flushQueue() {
  while (app.queue.length) {
    const op = app.queue[0];
    const res = await api(op.action, op.payload);
    if (op.action === 'log' && res.replaced) {
      // The server folded this log into an alert row that arrived first; drop the local copy.
      app.state.txns = app.state.txns.filter((t) => t.txn_id !== res.replaced);
    }
    app.queue.shift();
    await saveQueue();
  }
}

function mergeState(j) {
  const s = app.state;
  if (j.full) {
    const unsynced = new Set(app.queue.filter((q) => q.action === 'log').map((q) => q.payload.txn.txn_id));
    s.txns = [...j.txns, ...s.txns.filter((t) => unsynced.has(t.txn_id))];
  } else {
    const map = new Map(s.txns.map((t) => [t.txn_id, t]));
    for (const t of j.txns) map.set(t.txn_id, t);
    s.txns = [...map.values()];
  }
  Object.assign(s, {
    benefits: j.benefits || [],
    cycles: j.cycles || [],
    monthly: j.monthly || [],
    merchantRules: j.merchantRules || [],
    config: j.config || {},
    inbox: j.inbox || {},
    lastIngestAt: j.lastIngestAt,
    serverTime: j.serverTime,
    schemaVersion: j.schemaVersion,
    profile: j.profile || s.profile || null,
  });
}

async function sync({ full = false, quiet = true } = {}) {
  if (isDemo() || !isConfigured() || app.syncing || !navigator.onLine) return;
  app.syncing = true;
  renderChrome();
  try {
    await flushQueue();
    const since = full || !app.state.serverTime ? null : new Date(Date.parse(app.state.serverTime) - 120000).toISOString();
    const j = await api('state', since ? { since } : {});
    mergeState(j);
    refreshRules();
    app.lastError = null;
    await saveState();
    await maybeCloseCycles();
    if (!quiet) toast('Synced');
  } catch (e) {
    app.lastError = e.message;
    if (!quiet) toast(`Sync failed: ${e.message}`);
  } finally {
    app.syncing = false;
    render();
  }
}

/** Once a day, ask the server to snapshot each card's last closed statement cycle (server de-duplicates). */
async function maybeCloseCycles() {
  const today = E.periodKey('cal_month', new Date()) + '-' + new Date().getDate();
  if (localStorage.getItem(LS.cycleClose) === today) return;
  try {
    await api('cycle_close', { cycles: E.cycleWindows(app.rules, { now: new Date() }) });
    localStorage.setItem(LS.cycleClose, today);
  } catch {
    /* retried tomorrow */
  }
}

async function runBackfill() {
  if (!isConfigured()) return toast('Add the /exec URL and token first');
  app.backfill = { status: 'Starting…' };
  render();
  try {
    await flushQueue();
    let r = await api('backfill', { days: 120, reset: true });
    let rounds = 1;
    while (!r.done && rounds < 40) {
      app.backfill = { status: `Working… reached ${r.cursor ? fmtDate(r.cursor) : '…'}` };
      render();
      r = await api('backfill', { days: 120 });
      rounds += 1;
    }
    app.backfill = { status: r.done ? 'Backfill complete' : 'Paused: tap again to continue' };
    await sync({ full: true });
  } catch (e) {
    app.backfill = { status: `Backfill failed: ${e.message}` };
  }
  render();
}

// ------------------------------------------------------------------ actions

function defaultWizard(tile = E.NOW_TILES[0]) {
  return {
    tileId: tile.id,
    merchant: tile.merchant,
    category: tile.category,
    mode: tile.mode,
    forex: !!tile.forex,
    amount: '',
    sales: {},
    saleCapRs: Math.round((app.rules?.instantSale?.defaultCapPaise ?? 150000) / 100),
  };
}

function wizardSpend() {
  const w = app.wizard;
  return { amountPaise: Math.round(parseFloat(w.amount || '0') * 100) || 0, merchant: w.merchant, category: w.category, mode: w.mode, forex: w.forex };
}

function wizardResult() {
  const spend = wizardSpend();
  if (!spend.amountPaise) return null;
  const sales = {};
  for (const [bank, on] of Object.entries(app.wizard.sales)) if (on) sales[bank] = { capPaise: app.wizard.saleCapRs * 100 };
  return E.rankCards(spend, engineState(), app.rules, opts({ sales }));
}

async function logPayment(rank, channelOverride) {
  const res = wizardResult();
  const pick = res?.picks[rank - 1];
  if (!pick) return;
  const account = E.accountById(app.rules, pick.accountId);
  const channel = channelOverride || pick.channel;
  const now = new Date().toISOString();
  const w = app.wizard;
  const txn = {
    txn_id: uuid(),
    source: 'manual',
    source_ref: '',
    status: 'pending',
    account_id: account.id,
    card_last4: channel.startsWith('upi') && account.upiLast4 ? account.upiLast4 : account.last4[0],
    txn_ts: now,
    amount_paise: res.spend.amountPaise,
    currency: w.forex ? 'FX' : 'INR',
    fx_amount: null,
    merchant: w.merchant,
    merchant_raw: w.merchant,
    category: w.category,
    channel,
    note: w.forex ? 'Forex: INR amount is an estimate' : '',
    created_at: now,
    updated_at: now,
  };
  app.state.txns.push(txn);
  enqueue('log', { txn });
  if (pick.benefitId) {
    const use = { use_id: uuid(), benefit_id: pick.benefitId, account_id: account.id, ts: now, value_paise: pick.vBenefit, note: w.merchant };
    app.state.benefits.push(use);
    enqueue('benefit', { benefit: use });
  }
  await saveState();
  toast(`Logged ${money(txn.amount_paise)} on ${account.short} ••${txn.card_last4}`);
  app.wizard.amount = '';
  render();
  sync();
}

async function updateTxn(txnId, patch, msg) {
  const t = app.state.txns.find((x) => x.txn_id === txnId);
  if (!t) return;
  Object.assign(t, patch, { updated_at: new Date().toISOString() });
  enqueue('update', { txn_id: txnId, patch });
  await saveState();
  toast(msg);
  render();
  sync();
}

async function setDemo(on) {
  localStorage.setItem(LS.demo, on ? '1' : '0');
  if (on) {
    app.state = (await idb.get('state:demo')) || makeDemoState(new Date(), app.baseRules);
    if (!app.state.demo) app.state = makeDemoState(new Date(), app.baseRules);
    await saveState();
    toast('Demo data loaded');
  } else {
    app.state = (await idb.get('state:live')) || emptyState();
    toast('Demo mode off');
    sync({ full: true });
  }
  render();
}

async function saveSettingsFromForm(form) {
  const url = form.querySelector('[name=url]').value.trim();
  const token = form.querySelector('[name=token]').value.trim();
  if (url && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) return toast('That does not look like an Apps Script /exec URL');
  if (token && !/^[0-9a-f]{32}$/i.test(token)) return toast('The token is the 32-character value from the Config tab');
  if (url) localStorage.setItem(LS.url, url);
  if (token) localStorage.setItem(LS.token, token);
  toast('Saved on this device');
  if (isDemo()) await setDemo(false);
  else await sync({ full: true, quiet: false });
}

function saveConfigFromForm(form) {
  const haircuts = {};
  form.querySelectorAll('[data-haircut]').forEach((el) => {
    const v = parseFloat(el.value);
    if (Number.isFinite(v)) haircuts[el.dataset.haircut] = v;
  });
  const active_gates = [...form.querySelectorAll('[data-gate-on]:checked')].map((el) => el.dataset.gateOn);
  if (active_gates.length > 3) return toast('Steer at most 3 gates at once');
  const gate_values = {};
  form.querySelectorAll('[data-gate-value]').forEach((el) => {
    const v = parseFloat(el.value);
    if (Number.isFinite(v)) gate_values[el.dataset.gateValue] = Math.round(v * 100);
  });
  const cfg = { haircuts, active_gates, gate_values };
  localStorage.setItem(LS.config, JSON.stringify(cfg));
  enqueue('config', { patch: cfg });
  toast('Scoring settings saved');
  render();
  sync();
}

// ------------------------------------------------------------------ views

function renderChrome() {
  const pill = document.getElementById('syncPill');
  let cls = 'pill';
  let text;
  if (isDemo()) {
    cls += ' demo';
    text = 'Demo data';
  } else if (!isConfigured()) {
    text = 'Not connected';
  } else if (app.syncing) {
    text = 'Syncing…';
  } else if (app.lastError) {
    cls += ' bad';
    text = 'Sync error';
  } else if (app.state.lastIngestAt) {
    const mins = (Date.now() - Date.parse(app.state.lastIngestAt)) / 60000;
    cls += mins > STALE_MIN ? ' bad' : ' good';
    text = `${mins > STALE_MIN ? 'Stale' : 'Synced'} ${ago(app.state.lastIngestAt)}`;
  } else {
    text = 'Waiting for first sync';
  }
  if (app.queue.length) text += ` · ${app.queue.length} queued`;
  pill.className = cls;
  pill.innerHTML = `<span class="dot"></span><span>${esc(text)}</span>`;

  const count = E.inboxItems(app.state, app.rules, opts()).count;
  for (const btn of document.querySelectorAll('[data-tab="inbox"]')) {
    btn.querySelector('.badge')?.remove();
    if (count) btn.insertAdjacentHTML('beforeend', `<span class="badge">${count > 99 ? '99+' : count}</span>`);
  }
  for (const btn of document.querySelectorAll('nav.bottom [data-tab]')) btn.classList.toggle('on', btn.dataset.tab === app.tab);
}

function render() {
  if (!app.baseRules) return;
  refreshRules();
  renderChrome();
  const main = document.getElementById('main');
  const views = { now: viewNow, spend: viewSpend, inbox: viewInbox, vault: viewVault, settings: viewSettings };
  main.innerHTML = (views[app.tab] || viewNow)();
}

function connectBanner() {
  if (isDemo() || isConfigured()) return '';
  return `<div class="card banner stack">
    <div><strong>No backend connected yet.</strong> <span class="muted">Try everything with sample data, or paste your Apps Script /exec URL and token in Settings.</span></div>
    <div class="btns"><button class="btn violet" data-action="demo-on">Load demo data</button><button class="btn" data-action="tab" data-tab="settings">Open Settings</button></div>
  </div>`;
}

function viewNow() {
  const st = engineState();
  const o = opts();
  const cards = E.nowCards(st, app.rules, o);
  const sm = E.axisSmState(st, app.rules, o);
  const gates = E.gatesStatus(st, app.rules, o);
  const floor = sm.floorSpendPaise;
  const tiles = cards
    .map(({ tile, result }) => {
      const t = result.top;
      const rate = t ? t.score / tile.amountPaise : 0;
      return `<button class="tile" data-action="tile" data-tile="${tile.id}" data-bank="${esc(t?.bank || '')}">
        <span class="t-name">${esc(tile.label)}</span>
        <span class="t-card"><span class="bank-dot"></span><span class="ellipsis">${t ? `${esc(t.platform && t.ladderStep < 4 ? t.platform + ' · ' : '')}${esc(t.name)} <span class="last4">${esc(t.last4)}</span>` : '—'}</span></span>
        <span class="t-rate num">${t ? `<span class="grad">${pctTxt(rate)}</span>` : '—'} <small>on ${money(tile.amountPaise)}</small></span>
      </button>`;
    })
    .join('');
  const unlockMsg =
    sm.S > 0 && sm.O < floor
      ? `Spend ${money(floor - sm.O)} more via GPay/POS/online to start unlocking ${money(sm.S)} stuck cashback.`
      : sm.S > 0
        ? `Every ₹100 via GPay/POS/online now unlocks ₹1 of the ${money(sm.S)} surplus (2% total).`
        : `super.money UPI still earns 3% on the next ${money(Math.round(sm.H / 0.03))} of spend.`;
  const paid = paidSet();
  const dues = E.vaultSummary(st, app.rules, o)
    .filter((a) => a.statement?.billed && a.statement.daysLeft <= DUE_SOON_DAYS && !paid.has(a.statement.statementKey))
    .sort((a, b) => a.statement.daysLeft - b.statement.daysLeft);
  const duesCard = dues.length
    ? `<h2>Bills due</h2><div class="card">${dues
        .map(
          (a) => `<div class="list-item" data-bank="${esc(a.bank)}">
            <span class="bank-dot"></span>
            <div class="grow"><strong>${esc(a.short)}</strong> <span class="last4 muted small">••${esc(a.last4[0])}</span>
              <div class="small muted">Statement ${fmtYmd(a.statement.statementDate)} · pay by ${fmtYmd(a.statement.dueDate)}</div></div>
            <span class="tag ${a.statement.daysLeft <= 2 ? 'bad' : 'warn'}">${dueText(a.statement.daysLeft)}</span>
            <button class="btn sm" data-action="mark-paid" data-key="${esc(a.statement.statementKey)}">Paid</button>
          </div>`,
        )
        .join('')}</div>`
    : '';
  return `${connectBanner()}
    ${duesCard}
    <h2>Best card right now</h2>
    <div class="tiles">${tiles}</div>

    <h2>${esc(E.accountById(app.rules, 'AXIS_SM')?.short ?? '')} ••${esc(smLast4())} unlock meter</h2>
    <div class="card stack">
      <div class="row between small"><span class="muted">Other UPI / card spend (O) toward the ₹10,000 floor</span><span class="num">${money(sm.O)} / ${money(floor)}</span></div>
      ${bar(sm.O / floor, sm.O >= floor ? '' : 'violet')}
      <div class="kv num">
        <span class="k">3% headroom H</span><span>${money(sm.H)}</span>
        <span class="k">Trapped surplus S</span><span>${money(sm.S)}</span>
        <span class="k">3% cap this cycle</span><span>${money(sm.capO)} (paid ${money(sm.paid)})</span>
        <span class="k">super.money spend M</span><span>${money(sm.M)}${sm.unknownCount ? ` <span class="tag warn">${sm.unknownCount} untagged</span>` : ''}</span>
      </div>
      <div class="small muted">${esc(unlockMsg)} Cycle ends ${fmtDate(new Date(sm.end.getTime() - 1).toISOString())}.</div>
    </div>

    <h2>Gates</h2>
    <div class="card stack">
      ${gates
        .map(
          (g) => `<div>
            <div class="row between small"><span>${esc(g.label)} ${g.active ? '<span class="tag good">steering</span>' : ''} ${g.met ? '<span class="tag good">met</span>' : ''}</span>
            <span class="num muted">${money(g.confirmedPaise + g.pendingPaise)} / ${money(g.targetPaise)}</span></div>
            ${bar(g.confirmedPaise / g.targetPaise, g.met ? '' : 'violet', g.pendingPaise / g.targetPaise)}
          </div>`,
        )
        .join('')}
    </div>`;
}

function pickPrimary(p, spend) {
  const isSm = p.accountId === 'AXIS_SM';
  const smOther = p.routes?.find((r) => r.channel !== 'upi_supermoney');
  const smApp = p.routes?.find((r) => r.channel === 'upi_supermoney');
  const otherLabel = spend.mode === 'qr' ? 'GPay/PhonePe' : spend.mode === 'pos' ? 'POS / GPay' : 'Card / GPay';
  const account = E.accountById(app.rules, p.accountId);
  return `<div class="pick1">
    <div class="cardface" data-bank="${esc(p.bank)}">
      <div class="cf-top"><span class="rank">#1 pick</span><span class="payout">${esc(currencyLabel(p.currency))}</span></div>
      <div class="cf-bottom">
        <div><div class="cf-name">${esc(account?.name || p.name)}</div><div class="cf-num">•••• ${esc(p.last4)}</div></div>
        <span class="emv" aria-hidden="true"></span>
      </div>
    </div>
    <div class="body">
    <div class="row between">
      <span class="val num grad">${money(p.score, { sign: p.score > 0 })}</span>
      <span class="muted num">${pctTxt(p.effRate)} net value</span>
    </div>
    ${p.capLeftAfter != null && p.capPaise ? `<div class="small muted num" style="margin-top:4px">Cap left after: ${money(p.capLeftAfter)} of ${money(p.capPaise)}</div>` : ''}
    <div class="reason">${esc(p.reason)}</div>
    ${p.platform && p.ladderStep ? `<div class="alert info">Book on <strong>${esc(p.platform)}</strong> (movie ladder step ${p.ladderStep}).</div>` : ''}
    ${p.split?.second ? `<div class="alert">Split it: <strong class="num">${money(p.split.firstPaise)}</strong> on ${esc(p.name)} ••${esc(p.last4)} (cap runs out), then <strong class="num">${money(p.split.restPaise)}</strong> on ${esc(p.split.second.name)} ••${esc(p.split.second.last4)}.</div>` : ''}
    ${p.warnings.length ? `<div class="alert">${p.warnings.map(esc).join(' · ')}</div>` : ''}
    ${
      isSm
        ? `<div class="btns">
            <button class="btn primary" data-action="paid" data-rank="1" data-channel="upi_supermoney">super.money App (3%)<br><small class="num">${money(smApp?.score ?? 0)}</small></button>
            <button class="btn" data-action="paid" data-rank="1" data-channel="${spend.mode === 'qr' ? 'upi_other' : spend.mode}">${otherLabel} (1%)<br><small class="num">${money(smOther?.score ?? 0)}</small></button>
          </div>`
        : `<button class="btn primary block" style="margin-top:14px" data-action="paid" data-rank="1">I paid with this</button>`
    }
    </div>
  </div>`;
}

function pickSecondary(p) {
  return `<div class="pickn" data-bank="${esc(p.bank)}">
    <span class="r">#${p.rank}</span>
    <div class="grow">
      <div class="row" style="gap:7px"><span class="bank-dot"></span><strong class="ellipsis">${esc(p.name)}</strong> <span class="last4 muted small">••${esc(p.last4)}</span></div>
      <div class="small muted ellipsis">${esc(p.reason)}</div>
    </div>
    <div style="text-align:right">
      <div class="num"><strong>${money(p.score, { sign: p.score > 0 })}</strong></div>
      <button class="btn sm ghost" data-action="paid" data-rank="${p.rank}">Paid</button>
    </div>
  </div>`;
}

function viewSpend() {
  const w = app.wizard;
  const res = wizardResult();
  const spend = wizardSpend();
  const tiles = ALL_TILES.map((t) => `<button class="tile mini ${w.tileId === t.id ? 'sel' : ''}" data-action="pick-tile" data-tile="${t.id}"><span class="t-name">${esc(t.label)}</span></button>`).join('');
  const cats = app.rules.categories.map((c) => `<option value="${c}" ${c === w.category ? 'selected' : ''}>${c.replace(/_/g, ' ')}</option>`).join('');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((k) => `<button data-action="key" data-key="${k}">${k}</button>`).join('');
  const banks = (app.rules.instantSale?.banks || []).map((b) => `<button class="chip ${w.sales[b] ? 'on' : ''}" data-action="sale" data-bank="${b}">${b} 10%</button>`).join('');
  let results = `<p class="empty">Enter an amount to see the best card.</p>`;
  if (res) {
    const [first, ...rest] = res.picks;
    results = first ? pickPrimary(first, spend) + `<div style="margin-top:10px">${rest.slice(0, 2).map(pickSecondary).join('')}</div>` : `<p class="empty">No card can take this payment.</p>`;
    if (res.picks.length > 3) results += `<details style="margin-top:8px"><summary>All ${res.picks.length} cards</summary><div style="margin-top:6px">${res.picks.slice(3).map(pickSecondary).join('')}</div></details>`;
  }
  return `
    <h2>Where are you paying?</h2>
    <div class="strip">${tiles}</div>
    <div class="row" style="margin-top:10px; gap:8px">
      <label class="field grow"><span>Merchant</span><input type="text" data-input="merchant" value="${esc(w.merchant)}" maxlength="60"></label>
      <label class="field" style="width:42%"><span>Category</span><select data-input="category">${cats}</select></label>
    </div>

    <h2>How</h2>
    <div class="seg">${MODES.map(([m, l]) => `<button class="${w.mode === m ? 'on' : ''}" data-action="mode" data-mode="${m}">${l}</button>`).join('')}</div>
    <div class="chips" style="margin-top:8px">
      <button class="chip ${w.forex ? 'on' : ''}" data-action="forex">Foreign currency</button>
      ${banks}
    </div>
    ${Object.values(w.sales).some(Boolean) ? `<label class="field" style="margin-top:8px"><span>Sale cap per transaction (₹)</span><input type="number" inputmode="numeric" min="0" data-input="saleCap" value="${w.saleCapRs}"></label>` : ''}

    <div class="amount num"><span class="cur">₹</span>${esc(groupAmount(w.amount))}</div>
    <div class="chips" style="justify-content:center; margin-bottom:8px">${[100, 500, 1000, 2000, 5000].map((v) => `<button class="chip" data-action="quick" data-v="${v}">₹${v.toLocaleString('en-IN')}</button>`).join('')}</div>
    <div class="keypad">${keys}</div>

    <h2>Recommendation</h2>
    ${results}`;
}

function viewInbox() {
  const ib = E.inboxItems(app.state, app.rules, opts());
  const untagged = ib.untagged
    .map(
      (t) => `<div class="list-item">
        <div class="grow"><div><strong class="num">${money(t.amount_paise)}</strong> · ${esc(t.merchant || t.merchant_raw)}</div><div class="small muted">${fmtDateTime(t.txn_ts)} · ••${esc(t.card_last4 || smLast4())}</div></div>
        <div class="row" style="gap:6px">
          <button class="btn sm primary" data-action="tag" data-id="${esc(t.txn_id)}" data-channel="upi_supermoney">super.money</button>
          <button class="btn sm" data-action="tag" data-id="${esc(t.txn_id)}" data-channel="upi_other">Other UPI / POS</button>
        </div>
      </div>`,
    )
    .join('');
  const stale = ib.stale
    .map(
      (t) => `<div class="list-item">
        <div class="grow"><div><strong class="num">${money(t.amount_paise)}</strong> · ${esc(t.merchant)}</div><div class="small muted">${esc(accountName(t.account_id))} ••${esc(t.card_last4)} · logged ${ago(t.txn_ts)}. Did this go through?</div></div>
        <div class="row" style="gap:6px">
          <button class="btn sm primary" data-action="status" data-id="${esc(t.txn_id)}" data-status="confirmed">Confirm</button>
          <button class="btn sm" data-action="status" data-id="${esc(t.txn_id)}" data-status="declined">Declined</button>
        </div>
      </div>`,
    )
    .join('');
  return `
    <h2>Untagged ••${esc(smLast4())} payments (${ib.untagged.length})</h2>
    <div class="card">${untagged || '<p class="empty">Nothing to tag.</p>'}</div>
    <h2>Pending over 24 hours (${ib.stale.length})</h2>
    <div class="card">${stale || '<p class="empty">No stale logs.</p>'}</div>
    <h2>Unparsed emails</h2>
    <div class="card"><div class="row between"><span>${ib.unparsedCount ? `${ib.unparsedCount} alert email(s) could not be read.` : 'Every alert email was read.'}</span>${ib.unparsedCount ? '<span class="tag warn">check Sheet</span>' : ''}</div>
      <div class="small muted" style="margin-top:6px">Open the <em>Unparsed</em> tab in the CardBrain Ledger sheet to see them.</div></div>
    <h2>Paste a bank SMS</h2>
    <div class="card stack">
      <textarea rows="3" data-input="sms" placeholder="Paste a card alert SMS to add it" ${isDemo() || !isConfigured() ? 'disabled' : ''}></textarea>
      <button class="btn block" data-action="sms" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Send SMS to ledger</button>
    </div>`;
}

function statementLine(a) {
  const s = a.statement;
  if (!s) return '';
  if (s.pending) return `<div class="small muted">First statement not generated yet · due ${s.dueOffsetDays} days after it</div>`;
  const paid = paidSet().has(s.statementKey);
  const tag = s.billed
    ? paid
      ? '<span class="tag good">paid</span>'
      : `<span class="tag ${s.daysLeft <= 2 ? 'bad' : s.daysLeft <= DUE_SOON_DAYS ? 'warn' : ''}">${dueText(s.daysLeft)}</span>`
    : '';
  const text = s.billed
    ? `Statement ${fmtYmd(s.statementDate)} · pay by <strong>${fmtYmd(s.dueDate)}</strong>`
    : `Next statement ${fmtYmd(s.statementDate)} · due ${fmtYmd(s.dueDate)}`;
  return `<div class="row between small"><span class="muted">${text} <span class="faint">(${ordinal(a.stmtDay)})</span></span>${tag}</div>`;
}

function viewVault() {
  const v = E.vaultSummary(engineState(), app.rules, opts());
  const shownPools = new Set();
  return (
    `<h2>Cards (${app.rules.accounts.reduce((n, a) => n + a.last4.length, 0)} physical · ${app.rules.accounts.length} accounts) · total limit ${money(app.rules.totalCreditLimitPaise)}</h2>` +
    v
      .map((a) => {
        const poolNote = a.limitPool && shownPools.has(a.limitPool) ? ' (shared)' : '';
        if (a.limitPool) shownPools.add(a.limitPool);
        const availFrac = a.avail && a.limitPaise ? a.avail.availPaise / a.limitPaise : null;
        return `<div class="card vault-card">
          <div class="cardface" data-bank="${esc(a.bank)}">
            <div class="cf-top">
              <div><div class="cf-name">${esc(a.name)}</div><div class="cf-sub">${esc(a.network)} · ${a.type === 'debit' ? 'Debit' : 'Credit'}</div></div>
              <span class="emv" aria-hidden="true"></span>
            </div>
            <div class="cf-bottom">
              <span class="cf-num">•••• ${esc(a.last4[0])}</span>
              <span class="cf-sub">VALID THRU <strong>${esc(a.expiry)}</strong></span>
            </div>
          </div>
          <div class="details stack">
          <div class="chips">${[...a.last4, ...a.aliases].map((l) => `<button class="chip" data-action="copy" data-v="${esc(l)}" title="Copy last 4">••<span class="last4">${esc(l)}</span> ⧉</button>`).join('')}${a.expirySoon ? `<span class="tag ${a.expiresInDays < 90 ? 'bad' : 'warn'}" style="align-self:center">expires in ${Math.max(0, Math.round(a.expiresInDays / 30))} mo</span>` : ''}</div>
          ${
            a.limitPaise
              ? `<div><div class="row between small"><span class="muted">Available${poolNote}</span><span class="num">${a.avail ? money(a.avail.availPaise) : '—'} / ${money(a.limitPaise)}</span></div>${availFrac != null ? bar(availFrac, availFrac < 0.2 ? 'bad' : '') : ''}${a.avail ? `<div class="small faint">as of ${fmtDateTime(a.avail.asOf)}</div>` : ''}</div>`
              : a.dailyLimits
                ? `<div class="small muted num">Daily limits: ATM ${money(a.dailyLimits.atmPaise)} · POS ${money(a.dailyLimits.posPaise)}</div>`
                : ''
          }
          ${statementLine(a)}
          <div class="row between small"><span class="muted">This cycle (${esc(a.cycle.key)})</span><span class="num">${money(a.cycle.spendPaise)}</span></div>
          ${a.buckets
            .map(
              (b) => `<div><div class="row between small"><span class="muted">${esc(b.label)} (${esc(b.key)})</span><span class="num">${money(b.usedPaise)} / ${money(b.capPaise)}</span></div>${bar(b.usedPaise / b.capPaise, b.usedPaise >= b.capPaise ? 'bad' : 'violet')}</div>`,
            )
            .join('')}
          ${
            a.fee.annualPaise
              ? `<div><div class="row between small"><span class="muted">Fee waiver (${money(a.fee.annualPaise)}) ${esc(a.fee.yearKey)}</span><span class="num">${money(a.fee.yearSpendPaise)} / ${money(a.fee.waiverSpendPaise)}</span></div>${bar(a.fee.progress, a.fee.progress >= 1 ? '' : 'warn')}</div>`
              : `<div class="small muted">${a.fee.note ? esc(a.fee.note) : 'Lifetime free'}</div>`
          }
          </div>
        </div>`;
      })
      .join('')
  );
}

function viewSettings() {
  const cfg = E.effectiveConfig(app.rules, engineState());
  const url = localStorage.getItem(LS.url) || '';
  const hasToken = !!localStorage.getItem(LS.token);
  const haircuts = Object.entries(cfg.haircuts)
    .map(([k, v]) => `<label class="field"><span>${esc(currencyLabel(k))}</span><input type="number" step="0.01" min="0" max="1.5" data-haircut="${k}" value="${v}"></label>`)
    .join('');
  const gates = app.rules.gates
    .map(
      (g) => `<div class="switch"><div class="grow"><div>${esc(g.label)}</div><div class="small muted">Value B if met (₹)</div></div>
        <input type="number" style="width:96px" min="0" step="50" data-gate-value="${g.id}" value="${Math.round((cfg.gateValues[g.id] ?? g.defaultValuePaise ?? 0) / 100)}">
        <input type="checkbox" data-gate-on="${g.id}" ${cfg.activeGates.includes(g.id) ? 'checked' : ''} aria-label="Steer toward ${esc(g.label)}"></div>`,
    )
    .join('');
  const themeNow = window.cbTheme?.get() ?? 'noir';
  const themes = [
    ['noir', 'Noir'],
    ['auto', 'Auto'],
    ['aurora', 'Aurora'],
    ['gold', 'Gold'],
    ['frost', 'Frost'],
  ];
  return `
    <h2>Appearance</h2>
    <div class="card">
      <div class="swatches" role="radiogroup" aria-label="Theme">
        ${themes
          .map(
            ([id, label]) => `<button class="swatch glass ${themeNow === id ? 'on' : ''}" role="radio" aria-checked="${themeNow === id}" data-action="theme" data-pick="${id}">
              <div class="sw sw-${id}"></div>${label}</button>`,
          )
          .join('')}
      </div>
      <div class="small muted" style="margin-top:10px">Auto follows your phone: Noir in dark mode, Frost in light mode.</div>
    </div>

    <h2>Backend</h2>
    <form class="card stack" data-form="backend" autocomplete="off">
      <label class="field"><span>Apps Script /exec URL</span><input type="url" name="url" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(url)}"></label>
      <label class="field"><span>Token (Config tab, 32 characters)</span><input type="password" name="token" placeholder="${hasToken ? '•••••••• saved on this device' : 'paste token'}"></label>
      <div class="small muted">Stored only on this device. Sent only inside POST bodies, never in a URL.</div>
      <button class="btn primary block" type="submit">Save and sync</button>
    </form>

    <h2>Data</h2>
    <div class="card">
      <div class="switch"><div><div>Demo mode (no backend)</div><div class="small muted">Sample transactions across all 4 banks</div></div><input type="checkbox" data-action="demo-toggle" ${isDemo() ? 'checked' : ''}></div>
      <div class="btns">
        <button class="btn" data-action="force-sync" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Force sync now</button>
        <button class="btn" data-action="backfill" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Backfill 120 days</button>
      </div>
      ${app.backfill ? `<div class="small muted" style="margin-top:8px">${esc(app.backfill.status)}</div>` : ''}
      ${app.lastError ? `<div class="alert">Last sync error: ${esc(app.lastError)}</div>` : ''}
      ${isDemo() ? `<button class="btn ghost block" style="margin-top:8px" data-action="demo-reset">Regenerate demo data</button>` : ''}
    </div>

    <form data-form="config">
      <h2>Payout haircuts</h2>
      <div class="card"><div class="tiles" style="grid-template-columns:repeat(2,minmax(0,1fr))">${haircuts}</div></div>
      <h2>Gate steering (max 3)</h2>
      <div class="card">${gates}</div>
      <button class="btn primary block" style="margin-top:10px" type="submit">Save scoring settings</button>
    </form>

    <h2>About</h2>
    <div class="card small muted">Rulebook ${esc(app.rules.version)} · ${app.state.txns.length} transactions on this device · ${app.queue.length} queued${app.state.serverTime ? ` · server ${fmtDateTime(app.state.serverTime)}` : ''}
      <div style="margin-top:8px"><button class="btn sm ghost" data-action="wipe">Clear data on this device</button></div>
    </div>`;
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el || el.tagName === 'FORM') return;
  const a = el.dataset.action;
  const w = app.wizard;
  switch (a) {
    case 'tab':
      app.tab = el.dataset.tab;
      window.scrollTo(0, 0);
      render();
      break;
    case 'tile': {
      const t = ALL_TILES.find((x) => x.id === el.dataset.tile);
      app.wizard = defaultWizard(t);
      if (t.amountPaise) app.wizard.amount = String(t.amountPaise / 100);
      app.tab = 'spend';
      window.scrollTo(0, 0);
      render();
      break;
    }
    case 'pick-tile': {
      const t = ALL_TILES.find((x) => x.id === el.dataset.tile);
      Object.assign(w, { tileId: t.id, merchant: t.merchant, category: t.category, mode: t.mode, forex: !!t.forex });
      render();
      break;
    }
    case 'mode':
      w.mode = el.dataset.mode;
      render();
      break;
    case 'forex':
      w.forex = !w.forex;
      render();
      break;
    case 'sale':
      w.sales[el.dataset.bank] = !w.sales[el.dataset.bank];
      render();
      break;
    case 'key': {
      const k = el.dataset.key;
      if (k === '⌫') w.amount = w.amount.slice(0, -1);
      else if (k === '.') {
        if (!w.amount.includes('.')) w.amount = (w.amount || '0') + '.';
      } else if (!/\.\d\d$/.test(w.amount) && w.amount.replace('.', '').length < 9) {
        w.amount = w.amount === '0' ? k : w.amount + k;
      }
      render();
      break;
    }
    case 'quick':
      w.amount = el.dataset.v;
      render();
      break;
    case 'paid':
      await logPayment(Number(el.dataset.rank), el.dataset.channel);
      break;
    case 'tag':
      await updateTxn(el.dataset.id, { channel: el.dataset.channel }, el.dataset.channel === 'upi_supermoney' ? 'Tagged super.money' : 'Tagged other UPI / POS');
      break;
    case 'status':
      await updateTxn(el.dataset.id, { status: el.dataset.status }, el.dataset.status === 'confirmed' ? 'Confirmed' : 'Marked declined');
      break;
    case 'copy':
      try {
        await navigator.clipboard.writeText(el.dataset.v);
        toast(`Copied ${el.dataset.v}`);
      } catch {
        toast(el.dataset.v);
      }
      break;
    case 'theme':
      window.cbTheme?.set(el.dataset.pick);
      render();
      break;
    case 'mark-paid': {
      const set = paidSet();
      set.add(el.dataset.key);
      localStorage.setItem(LS.paid, JSON.stringify([...set].slice(-60)));
      toast('Marked paid');
      render();
      break;
    }
    case 'demo-on':
      await setDemo(true);
      break;
    case 'demo-toggle':
      await setDemo(el.checked);
      break;
    case 'demo-reset':
      app.state = makeDemoState(new Date(), app.baseRules);
      await saveState();
      toast('Demo data regenerated');
      render();
      break;
    case 'force-sync':
      await sync({ full: true, quiet: false });
      break;
    case 'backfill':
      await runBackfill();
      break;
    case 'sms': {
      const text = document.querySelector('[data-input="sms"]').value.trim();
      if (!text) return;
      try {
        const r = await api('sms', { text, receivedAt: new Date().toISOString() });
        toast(r.unparsed ? 'Saved to Unparsed' : r.skipped ? `Skipped (${r.skipped})` : `SMS ${r.action}`);
        await sync();
      } catch (e) {
        toast(`SMS failed: ${e.message}`);
      }
      break;
    }
    case 'wipe':
      if (!confirm('Clear transactions, queue and settings stored on this device? Your Google Sheet is not touched.')) return;
      await idb.del('state:live');
      await idb.del('state:demo');
      await idb.del('queue');
      Object.values(LS).forEach((k) => localStorage.removeItem(k));
      location.reload();
      break;
  }
});

document.addEventListener('input', (ev) => {
  const el = ev.target.closest('[data-input]');
  if (!el || !app.wizard) return;
  const k = el.dataset.input;
  if (k === 'merchant') {
    app.wizard.merchant = el.value;
    app.wizard.tileId = null;
    clearTimeout(document._typing);
    document._typing = setTimeout(() => {
      const pos = el.selectionStart;
      render();
      const again = document.querySelector('[data-input="merchant"]');
      again?.focus();
      again?.setSelectionRange(pos, pos);
    }, 400);
  } else if (k === 'saleCap') {
    app.wizard.saleCapRs = Math.max(0, Number(el.value) || 0);
  }
});

document.addEventListener('change', (ev) => {
  const el = ev.target.closest('[data-input]');
  if (!el || !app.wizard) return;
  if (el.dataset.input === 'category') {
    app.wizard.category = el.value;
    render();
  } else if (el.dataset.input === 'saleCap') {
    render();
  }
});

document.addEventListener('submit', async (ev) => {
  const form = ev.target.closest('[data-form]');
  if (!form) return;
  ev.preventDefault();
  if (form.dataset.form === 'backend') await saveSettingsFromForm(form);
  if (form.dataset.form === 'config') saveConfigFromForm(form);
});

window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    render();
    sync();
  }
});
setInterval(() => {
  if (document.visibilityState === 'visible') sync();
  renderChrome();
}, SYNC_EVERY_MS);

// ------------------------------------------------------------------ boot

async function boot() {
  app.baseRules = await (await fetch('./rules.json', { cache: 'no-cache' })).json();
  app.queue = (await idb.get('queue')) || [];
  app.state = (await idb.get(stateKey())) || (isDemo() ? makeDemoState(new Date(), app.baseRules) : emptyState());
  refreshRules();
  app.wizard = defaultWizard();
  const params = new URLSearchParams(location.search);
  if (['now', 'spend', 'inbox', 'vault', 'settings'].includes(params.get('tab'))) app.tab = params.get('tab');
  if (params.get('demo') === '1' && !isDemo()) await setDemo(true);
  render();
  if (!isDemo() && !isConfigured() && !localStorage.getItem('cb.prompted')) {
    localStorage.setItem('cb.prompted', '1');
    if (confirm('No backend configured yet. Load demo data so you can try CardBrain right away?')) await setDemo(true);
  }
  sync();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot().catch((e) => {
  document.getElementById('main').innerHTML = `<div class="card alert">Could not start: ${esc(e.message)}</div>`;
});
