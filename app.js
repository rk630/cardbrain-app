// CardBrain v1 PWA. Scoring is local (engine.js); the backend is only synced in the background.
// The /exec URL and token live in localStorage on this device only and are only ever sent in a POST body.

import * as E from './engine.js';
import * as L from './ledger.js';
import * as Lock from './lock.js';
import * as H from './health.js';
import { makeDemoState } from './demo-data.js';
import * as G from './google.js';
import { createLocalBackend } from './local-backend.js';

const LS = { url: 'cb.execUrl', token: 'cb.token', demo: 'cb.demo', config: 'cb.localConfig', cycleClose: 'cb.lastCycleClose', paid: 'cb.paidStatements', mode: 'cb.mode' };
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

/** Merchant choices per category. Names must match the card rules exactly (e.g. "BookMyShow", "Cult.fit"). */
const CURATED_MERCHANTS = {
  shopping: ['Amazon', 'Flipkart', 'Tata CLiQ', 'Croma', 'Reliance Digital', 'Meesho', 'Samsung', 'Tata Neu'],
  apparel: ['Myntra', 'Ajio', 'Zara', 'H&M', 'Westside'],
  groceries: ['Blinkit', 'Zepto', 'Instamart', 'BigBasket', 'JioMart', 'DMart', 'More'],
  food_delivery: ['Swiggy', 'Zomato'],
  dining: ['Restaurant', 'EazyDiner', 'magicpin', 'Cafe'],
  movies: ['District', 'BookMyShow', 'PVR', 'INOX'],
  travel: ['Cleartrip', 'MakeMyTrip', 'Goibibo', 'IndiGo', 'Air India', 'Yatra', 'EaseMyTrip', 'Ixigo'],
  cab: ['Uber', 'Rapido', 'Ola'],
  fuel: ['Fuel', 'IOCL', 'HPCL', 'BPCL'],
  utilities: ['BESCOM', 'Electricity bill', 'Water bill', 'Gas bill'],
  telecom: ['Airtel', 'Jio', 'Vi'],
  insurance: ['PolicyBazaar', 'LIC'],
  entertainment: ['Sony LIV', 'Netflix', 'Spotify', 'JioHotstar'],
  fitness: ['Cult.fit'],
  railways: ['IRCTC'],
  jewellery: ['Tanishq', 'Malabar Gold', 'Vysyaraju Jewellers'],
  health: ['Pharmacy', 'Apollo', 'Tata 1mg'],
  transit_tolls: ['Metro', 'FASTag'],
};
const CUSTOM_MERCHANTS_KEY = 'cb.customMerchants';
const customMerchants = () => {
  try {
    return JSON.parse(localStorage.getItem(CUSTOM_MERCHANTS_KEY) || '{}');
  } catch {
    return {};
  }
};
function rememberMerchant(category, name) {
  const all = customMerchants();
  const list = (all[category] || []).filter((m) => m.toLowerCase() !== name.toLowerCase());
  all[category] = [name, ...list].slice(0, 20);
  localStorage.setItem(CUSTOM_MERCHANTS_KEY, JSON.stringify(all));
}
const prettyCat = (c) => {
  const s = String(c || 'other').replace(/_/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
};
function merchantOptions(category) {
  return L.merchantSuggestions(app.state.txns, category, CURATED_MERCHANTS[category] || [], customMerchants()[category] || []);
}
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
  // Activity tab
  filter: { q: '', accountId: '', category: '', status: 'all', range: '90d', sort: 'new' },
  activityLimit: 150,
  openTxn: null,
  // Lock screen
  locked: !!Lock.readLock(),
  pinEntry: '',
  lockMsg: '',
  hiddenAt: 0,
  pinSetup: null, // { step: 'new'|'confirm'|'remove', first }
};
const PRIVACY_KEY = 'cb.privacy';
const isPrivate = () => localStorage.getItem(PRIVACY_KEY) === '1';
function applyPrivacy() {
  document.documentElement.classList.toggle('privacy', isPrivate());
  const b = document.getElementById('privacyBtn');
  if (b) {
    b.setAttribute('aria-pressed', String(isPrivate()));
    b.title = isPrivate() ? 'Show amounts' : 'Hide amounts';
  }
}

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
/** Signed in with Google: this phone reads Gmail itself and keeps the ledger (no Apps Script, no Sheet). */
const isGoogle = () => localStorage.getItem(LS.mode) === 'google';
const isConfigured = () => isGoogle() || !!(localStorage.getItem(LS.url) && localStorage.getItem(LS.token));
const GMAIL_EVERY_MS = 2 * 60000;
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
const smLast4 = () => E.smAccountOf(app.rules)?.last4[0] ?? '';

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
const fmtTime = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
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

let localBe = null;
let backupTimer = null;
function local() {
  return (localBe ??= createLocalBackend({
    store: { load: () => idb.get('local:db'), save: (db) => idb.set('local:db', db) },
    gmail: G.gmail,
    onChange: () => {
      clearTimeout(backupTimer);
      backupTimer = setTimeout(backupToDrive, 15000);
    },
  }));
}

/** Copy the ledger to the hidden CardBrain folder in the user's own Google Drive (quietly; retried on the next change). */
async function backupToDrive({ quiet = true } = {}) {
  if (!isGoogle() || !G.savedToken()) return;
  try {
    await G.drive.save(await local().snapshot());
    localStorage.setItem('cb.lastBackup', new Date().toISOString());
    if (!quiet) {
      toast('Backed up to your Google Drive');
      render();
    }
  } catch (e) {
    if (!quiet) toast(`Backup failed: ${e.message}`);
  }
}

async function api(action, payload = {}) {
  if (isGoogle()) {
    const j = await local().handle(action, payload);
    if (!j.ok) throw new Error(j.error || 'Request failed');
    return j;
  }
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
    profileSource: j.profileSource || s.profileSource || null,
    discovered: j.discovered || [],
    backendVersion: j.backendVersion || null,
  });
}

async function sync({ full = false, quiet = true } = {}) {
  if (isDemo() || !isConfigured() || app.syncing || !navigator.onLine) return;
  app.syncing = true;
  renderChrome();
  try {
    await flushQueue();
    if (isGoogle()) await checkGmail({ force: full });
    const since = full || !app.state.serverTime ? null : new Date(Date.parse(app.state.serverTime) - 120000).toISOString();
    const j = await api('state', since ? { since } : {});
    mergeState(j);
    if (isGoogle()) app.state.mode = 'google';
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

/** Google mode: read new bank e-mails from Gmail (needs a sign-in token, which lasts about an hour). */
async function checkGmail({ force = false } = {}) {
  if (!G.savedToken()) {
    app.needGoogle = true;
    return;
  }
  const last = Date.parse(localStorage.getItem('cb.lastGmail') || 0);
  if (!force && Date.now() - last < GMAIL_EVERY_MS) return;
  try {
    await api('ingest');
    app.needGoogle = false;
    localStorage.setItem('cb.lastGmail', new Date().toISOString());
  } catch (e) {
    if (G.isAuthError(e)) app.needGoogle = true;
    else throw e;
  }
}

/** Sign in with Google (from a tap). First time on this phone: restore the Drive backup if there is one. */
async function googleSignIn() {
  const first = !isGoogle();
  try {
    await G.signIn({ consent: first });
  } catch (e) {
    toast(e.message);
    return;
  }
  app.needGoogle = false;
  if (first) {
    localStorage.setItem(LS.mode, 'google');
    if (isDemo()) localStorage.setItem(LS.demo, '0');
    app.state = (await idb.get('state:live')) || emptyState();
    try {
      if (await local().isEmpty()) {
        const backup = await G.drive.load();
        if (backup) {
          await local().restore(backup);
          toast('Restored your data from Google Drive');
        }
      }
    } catch {
      /* no backup yet */
    }
  }
  await sync({ full: true, quiet: false });
  if (first && !Object.keys(app.state.profile?.accounts || {}).length) {
    app.tab = 'settings';
    app.settingsPage = 'cards';
    render();
    toast('Signed in. Let CardBrain find your cards.');
  }
}

async function googleSignOut() {
  if (!confirm('Sign out of Google on this phone? Your data stays on this phone and in your Google Drive backup.')) return;
  await backupToDrive();
  await G.signOut();
  localStorage.removeItem(LS.mode);
  app.state = emptyState();
  await idb.del('state:live');
  await idb.del('local:db');
  localBe = null;
  toast('Signed out');
  render();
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
  if (!isConfigured()) return toast('Sign in with Google first');
  if (isGoogle() && !G.savedToken()) {
    try {
      await G.signIn();
    } catch (e) {
      return toast(e.message);
    }
  }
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
    customMerchant: false,
    note: '',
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

/** Typical spend for the chosen merchant/category, used to suggest a card before an amount is typed. */
function previewAmount() {
  const w = app.wizard;
  const tile = ALL_TILES.find((t) => t.id === w.tileId);
  return L.typicalAmount(app.state.txns, { category: w.category, merchant: w.merchant }, new Date(), tile?.amountPaise || 50000);
}

function wizardResult() {
  const spend = wizardSpend();
  const preview = !spend.amountPaise;
  if (preview) spend.amountPaise = previewAmount();
  const sales = {};
  for (const [bank, on] of Object.entries(app.wizard.sales)) if (on) sales[bank] = { capPaise: app.wizard.saleCapRs * 100 };
  const res = E.rankCards(spend, engineState(), app.rules, opts({ sales }));
  res.preview = preview;
  return res;
}

async function logPayment(rank, channelOverride) {
  const res = wizardResult();
  if (res.preview) {
    toast('Enter the amount you paid first');
    document.querySelector('.amount')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }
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
    merchant: w.merchant || prettyCat(w.category),
    merchant_raw: w.merchant || prettyCat(w.category),
    category: w.category,
    channel,
    note: [String(w.note || '').trim(), w.forex ? 'Forex: INR amount is an estimate' : ''].filter(Boolean).join(' · '),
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
  if (w.customMerchant && w.merchant.trim()) rememberMerchant(w.category, w.merchant.trim());
  await saveState();
  toast(`Logged ${money(txn.amount_paise)} on ${account.short} ••${txn.card_last4}`);
  app.wizard.amount = '';
  app.wizard.note = '';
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
  if (url && !/^https:\/\/script\.google\.com\/(?:a\/macros\/[^/]+|macros)\/s\/[\w-]+\/exec$/.test(url)) return toast('Paste the Web app URL ending in /exec (Deploy > Manage deployments)');
  if (token && !/^[A-Za-z0-9_-]{16,128}$/.test(token)) return toast('Paste the token value from the Config tab of your Sheet');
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
  } else if (isGoogle() && app.needGoogle) {
    cls += ' warn';
    text = 'Tap to check Gmail';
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
  applyPrivacy();
  const lockEl = document.getElementById('lockScreen');
  document.documentElement.classList.toggle('is-locked', app.locked);
  if (app.locked) {
    lockEl.hidden = false;
    lockEl.innerHTML = viewLock();
    document.getElementById('main').innerHTML = '';
    return;
  }
  lockEl.hidden = true;
  lockEl.innerHTML = '';
  renderChrome();
  const main = document.getElementById('main');
  const views = { now: viewNow, spend: viewSpend, activity: viewActivity, inbox: viewInbox, vault: viewVault, settings: viewSettings };
  main.dataset.view = app.tab;
  let html;
  try {
    html = (views[app.tab] || viewNow)();
  } catch (e) {
    // Never leave the previous screen up: show what failed so it can be reported.
    console.error(e);
    app.lastRenderError = `${app.tab}: ${e && e.message}\n${String((e && e.stack) || '').split('\n').slice(0, 4).join('\n')}`;
    html = `<div class="card alert" style="margin-top:16px">
      <strong>This screen hit an error.</strong>
      <div class="small redacted" style="margin-top:6px">${esc(app.lastRenderError)}</div>
      <div class="btns"><button class="btn sm" data-action="copy-error">Copy error</button><button class="btn sm ghost" data-action="tab" data-tab="activity">Go to Activity</button></div>
    </div>`;
  }
  main.innerHTML = html;
}

// ------------------------------------------------------------------ lock screen

function viewLock() {
  const lock = Lock.readLock();
  const dots = Array.from({ length: lock?.len || 4 }, (_, i) => `<i class="${i < app.pinEntry.length ? 'on' : ''}"></i>`).join('');
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', lock?.bio ? 'bio' : '', '0', '⌫']
    .map((k) =>
      k === 'bio'
        ? `<button data-action="lock-bio" aria-label="Unlock with fingerprint"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 11v3m-4.5-3a4.5 4.5 0 0 1 9 0v1.5M5 9.5a7 7 0 0 1 14 0V12m-10 6c1-1.5 1.5-3.5 1.5-6M15 13.5c0 2.5-.5 4.5-1.5 6"/></svg></button>`
        : k
          ? `<button data-action="lock-key" data-key="${k}">${k}</button>`
          : '<span></span>',
    )
    .join('');
  return `<div class="lock-inner">
    <img src="./icon.svg" alt="" class="lock-logo">
    <div class="lock-title">CardBrain is locked</div>
    <div class="lock-dots" aria-label="${app.pinEntry.length} digits entered">${dots}</div>
    <div class="lock-msg small" role="status">${esc(app.lockMsg)}</div>
    <div class="keypad lock-keys">${keys}</div>
    <button class="btn ghost sm" data-action="lock-forgot" style="margin-top:14px">Forgot PIN?</button>
  </div>`;
}

async function lockKey(k) {
  const len = Lock.readLock()?.len || 4;
  if (k === '⌫') app.pinEntry = app.pinEntry.slice(0, -1);
  else if (app.pinEntry.length < len) app.pinEntry += k;
  app.lockMsg = '';
  render();
  if (app.pinEntry.length === len) {
    const r = await Lock.checkPin(app.pinEntry);
    if (r.ok) return unlock();
    app.pinEntry = '';
    app.lockMsg = r.waitMs ? `Too many tries. Wait ${Math.ceil(r.waitMs / 1000)} s.` : `Wrong PIN · ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left`;
    render();
  }
}

function unlock() {
  app.locked = false;
  app.pinEntry = '';
  app.lockMsg = '';
  render();
  sync();
}

function connectBanner() {
  if (isDemo() || isConfigured()) return '';
  return `<div class="card banner stack">
    <div><strong>Welcome to CardBrain.</strong> <span class="muted">Sign in with Google so CardBrain can read the bank alert e-mails in your Gmail. Your data stays on this phone and in your own Google Drive.</span></div>
    <div class="btns"><button class="btn primary" data-action="google-signin">Sign in with Google</button><button class="btn" data-action="demo-on">Try demo data</button></div>
  </div>`;
}

/** A user whose cards live in their own Sheet and who has not added any yet. */
function noCardsBanner() {
  if (isDemo() || !isConfigured() || app.rules.accounts.length) return '';
  return `<div class="card banner stack">
    <div><strong>Add your cards.</strong> <span class="muted">CardBrain needs each card's type, last 4 digits and statement day to read your alerts and pick the best card.</span></div>
    <div class="btns"><button class="btn primary" data-action="tab" data-tab="settings" data-page="cards">Open My cards</button></div>
  </div>`;
}

function viewNow() {
  if (!isDemo() && !isConfigured()) {
    return `${connectBanner()}
    <div class="card stack small muted">
      <div><strong style="color:var(--text)">How it works</strong></div>
      <div>1. Sign in with Google and allow CardBrain to read your Gmail.</div>
      <div>2. Add your cards: type, last 4 digits and statement day.</div>
      <div>3. CardBrain reads your bank alerts (Axis, SBI, HDFC, ICICI) and shows the best card for every spend.</div>
    </div>`;
  }
  const st = engineState();
  const o = opts();
  const cards = E.nowCards(st, app.rules, o);
  const sm = E.axisSmState(st, app.rules, o);
  const gates = E.gatesStatus(st, app.rules, o);
  const floor = sm?.floorSpendPaise ?? 0;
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
  const unlockMsg = !sm
    ? ''
    : sm.S > 0 && sm.O < floor
      ? `Spend ${money(floor - sm.O)} more via GPay/POS/online to start unlocking ${money(sm.S)} stuck cashback.`
      : sm.S > 0
        ? `Every ₹100 via GPay/POS/online now unlocks ₹1 of the ${money(sm.S)} surplus (2% total).`
        : `super.money UPI still earns 3% on the next ${money(Math.round(sm.H / 0.03))} of spend.`;
  const paid = paidSet();
  // A bill shows only while something is actually owed: nothing spent = no bill; payments from e-mail clear it.
  const dues = E.vaultSummary(st, app.rules, o)
    .filter((a) => a.bill?.status === 'due' && a.bill.daysLeft != null && a.bill.daysLeft <= DUE_SOON_DAYS && !paid.has(a.bill.statementKey))
    .sort((a, b) => a.bill.daysLeft - b.bill.daysLeft);
  const duesCard = dues.length
    ? `<h2>Bills due</h2><div class="card">${dues
        .map(
          (a) => `<div class="list-item" data-bank="${esc(a.bank)}">
            <span class="bank-dot"></span>
            <div class="grow"><strong>${esc(a.short)}</strong> <span class="last4 muted small">••${esc(a.last4[0])}</span>
              <div class="small muted">Pay by ${fmtYmd(a.bill.dueDate)} · ${a.bill.exact ? 'from statement' : 'estimate from your alerts'}${a.bill.paidPaise > 0 ? ` · paid ${money(a.bill.paidPaise)}` : ''}</div></div>
            <div style="text-align:right"><div class="num"><strong>${a.bill.exact ? '' : '≈'}${money(a.bill.outstandingPaise)}</strong></div><span class="tag ${a.bill.daysLeft <= 2 ? 'bad' : 'warn'}">${dueText(a.bill.daysLeft)}</span></div>
            <button class="btn sm" data-action="mark-paid" data-key="${esc(a.bill.statementKey)}">Paid</button>
          </div>`,
        )
        .join('')}</div>`
    : '';
  const snap = L.spendSnapshot(app.state.txns, new Date());
  const recent = L.recentTxns(app.state.txns, 5, new Date());
  const delta = snap.deltaPaise;
  const deltaTxt = snap.prevToDatePaise
    ? `<span class="delta ${delta > 0 ? 'up' : 'down'}">${delta > 0 ? '▲' : '▼'} ${money(Math.abs(delta))}</span> vs same day last month`
    : 'No spends yet last month to compare';
  return `${connectBanner()}${noCardsBanner()}
    <div class="card snapshot">
      <div class="small muted">Spent in ${esc(snap.monthLabel)}</div>
      <div class="snap-big num">${money(snap.monthPaise)}</div>
      <div class="small muted num">${deltaTxt}</div>
      <div class="snap-row">
        <div><div class="small muted">Today</div><div class="num">${money(snap.todayPaise)}</div></div>
        <div><div class="small muted">Last 7 days</div><div class="num">${money(snap.weekPaise)}</div></div>
        <div><div class="small muted">Transactions</div><div class="num">${snap.count}</div></div>
      </div>
    </div>
    ${duesCard}
    <h2>Best card right now</h2>
    <div class="tiles">${tiles}</div>
    ${
      recent.length
        ? `<h2 class="row between"><span>Recent spends</span><button class="link" data-action="tab" data-tab="activity">See all</button></h2>
          <div class="card txns">${recent.map((t) => txnRow(t, { withDate: true })).join('')}</div>`
        : ''
    }

    ${sm || gates.length ? `<div class="cols">${sm ? `<section>
    <h2>${esc(E.smAccountOf(app.rules)?.short ?? '')} ••${esc(smLast4())} unlock meter</h2>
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
    </section>` : ''}${gates.length ? `<section>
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
    </div>
    </section>` : ''}</div>` : ''}`;
}

function pickPrimary(p, spend) {
  const isSm = p.accountId === E.smAccountOf(app.rules)?.id;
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
    ${p.benefitId ? `<button class="btn sm ghost block" style="margin-top:8px" data-action="benefit-used" data-benefit="${esc(p.benefitId)}" data-account="${esc(p.accountId)}">Already used ${esc(p.benefitLabel || 'this offer')} this month? Skip it</button>` : ''}
    ${p.split?.second ? `<div class="alert">Split it: <strong class="num">${money(p.split.firstPaise)}</strong> on ${esc(p.name)} ••${esc(p.last4)} (cap runs out), then <strong class="num">${money(p.split.restPaise)}</strong> on ${esc(p.split.second.name)} ••${esc(p.split.second.last4)}.</div>` : ''}
    ${p.warnings.length ? `<div class="alert">${p.warnings.map(esc).join(' · ')}</div>` : ''}
    ${
      !spend.amountPaise
        ? `<button class="btn block" style="margin-top:14px" data-action="focus-amount">Enter the amount to log this payment</button>`
        : isSm
        ? `<div class="btns">
            <button class="btn primary" data-action="paid" data-rank="1" data-channel="upi_supermoney">super.money App (3%)<br><small class="num">${money(smApp?.score ?? 0)}</small></button>
            <button class="btn" data-action="paid" data-rank="1" data-channel="${spend.mode === 'qr' ? 'upi_other' : spend.mode}">${otherLabel} (1%)<br><small class="num">${money(smOther?.score ?? 0)}</small></button>
          </div>`
        : `<button class="btn primary block" style="margin-top:14px" data-action="paid" data-rank="1">I paid with this</button>`
    }
    </div>
  </div>`;
}

function pickSecondary(p, preview = false) {
  return `<div class="pickn" data-bank="${esc(p.bank)}">
    <span class="r">#${p.rank}</span>
    <div class="grow">
      <div class="row" style="gap:7px"><span class="bank-dot"></span><strong class="ellipsis">${esc(p.name)}</strong> <span class="last4 muted small">••${esc(p.last4)}</span></div>
      <div class="small muted ellipsis">${esc(p.reason)}</div>
    </div>
    <div style="text-align:right">
      <div class="num"><strong>${money(p.score, { sign: p.score > 0 })}</strong></div>
      ${preview ? '' : `<button class="btn sm ghost" data-action="paid" data-rank="${p.rank}">Paid</button>`}
    </div>
  </div>`;
}

function viewSpend() {
  const w = app.wizard;
  const res = wizardResult();
  const spend = wizardSpend();
  const tiles = ALL_TILES.map((t) => `<button class="tile mini ${w.tileId === t.id ? 'sel' : ''}" data-action="pick-tile" data-tile="${t.id}"><span class="t-name">${esc(t.label)}</span></button>`).join('');
  const cats = app.rules.categories.map((c) => `<option value="${c}" ${c === w.category ? 'selected' : ''}>${esc(prettyCat(c))}</option>`).join('');
  const mlist = merchantOptions(w.category);
  if (w.merchant && !w.customMerchant && !mlist.some((m) => m.toLowerCase() === w.merchant.toLowerCase())) mlist.unshift(w.merchant);
  const anyLabel = w.category === 'movies' ? 'Any (suggest the best platform)' : `Any ${prettyCat(w.category).toLowerCase()} merchant`;
  const merchantSel = `<select data-input="merchantSel" aria-label="Merchant">
      <option value="" ${!w.merchant && !w.customMerchant ? 'selected' : ''}>${esc(anyLabel)}</option>
      ${mlist.map((m) => `<option value="${esc(m)}" ${!w.customMerchant && m.toLowerCase() === String(w.merchant).toLowerCase() ? 'selected' : ''}>${esc(m)}</option>`).join('')}
      <option value="__new" ${w.customMerchant ? 'selected' : ''}>＋ New merchant…</option>
    </select>`;
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '.', '0', '⌫'].map((k) => `<button data-action="key" data-key="${k}">${k}</button>`).join('');
  const banks = (app.rules.instantSale?.banks || []).map((b) => `<button class="chip ${w.sales[b] ? 'on' : ''}" data-action="sale" data-bank="${b}">${b} 10%</button>`).join('');
  const [first, ...rest] = res.picks;
  let results = first
    ? pickPrimary(first, spend) + `<div style="margin-top:10px">${rest.slice(0, 2).map((p) => pickSecondary(p, res.preview)).join('')}</div>`
    : `<p class="empty">No card can take this payment.</p>`;
  if (res.picks.length > 3) results += `<details style="margin-top:8px"><summary>All ${res.picks.length} cards</summary><div style="margin-top:6px">${res.picks.slice(3).map((p) => pickSecondary(p, res.preview)).join('')}</div></details>`;
  const bestBar = first
    ? `<button class="bestbar" data-action="scroll-reco" data-bank="${esc(first.bank)}">
        <span class="bank-dot"></span>
        <span class="grow ellipsis"><span class="muted">Best:</span> <strong>${esc(first.platform && first.ladderStep < 4 ? first.platform + ' · ' : '')}${esc(first.name)}</strong> <span class="last4">••${esc(first.last4)}</span></span>
        <span class="num"><strong>${money(first.score, { sign: first.score > 0 })}</strong> <span class="muted">${pctTxt(first.effRate)}</span></span>
      </button>`
    : '';
  if (res.ladder) {
    const st = (s) => (s.eligible ? '<span class="tag good">available</span>' : `<span class="tag">${esc(s.why)}</span>`);
    results += `<div class="card ladder" style="margin-top:12px">
      <div class="small muted" style="margin-bottom:6px">Movie offers this month, in the order CardBrain tries them</div>
      ${res.ladder
        .map((s) => {
          const acct = s.accountId ? E.accountById(app.rules, s.accountId) : null;
          return `<div class="ladder-row"><span class="ladder-n">${s.step}</span><div class="grow"><div>${esc(s.label)}</div><div class="small muted">${esc(acct ? `${acct.short} ••${acct.last4[0]}` : '')}${s.platform ? ` · ${esc(s.platform)}` : ''}</div></div>${st(s)}</div>`;
        })
        .join('')}
    </div>`;
  }
  const recoNote = res.preview
    ? `<div class="small muted" style="margin:-4px 2px 10px">For a typical ${money(res.spend.amountPaise)} here. Type your amount for exact numbers.</div>`
    : '';
  return `<div class="split"><div class="split-main">
    <h2>Where are you paying?</h2>
    <div class="strip">${tiles}</div>
    <div class="row" style="margin-top:10px; gap:8px; align-items:flex-end">
      <label class="field" style="width:42%"><span>Category</span><select data-input="category">${cats}</select></label>
      <label class="field grow"><span>Merchant</span>${merchantSel}</label>
    </div>
    <label class="field" style="margin-top:8px"><span>What's it for? (optional)</span><input type="text" data-input="note" maxlength="120" value="${esc(w.note || '')}" placeholder="e.g. milk, birthday gift, office lunch" autocomplete="off"></label>
    ${w.customMerchant ? `<label class="field" style="margin-top:8px"><span>New merchant name</span><input type="text" data-input="merchant" value="${esc(w.merchant)}" maxlength="40" placeholder="e.g. Cinepolis" autocomplete="off"></label>` : ''}

    <h2>How</h2>
    <div class="seg">${MODES.map(([m, l]) => `<button class="${w.mode === m ? 'on' : ''}" data-action="mode" data-mode="${m}">${l}</button>`).join('')}</div>
    <div class="chips" style="margin-top:8px">
      <button class="chip ${w.forex ? 'on' : ''}" data-action="forex">Foreign currency</button>
      ${banks}
    </div>
    ${Object.values(w.sales).some(Boolean) ? `<label class="field" style="margin-top:8px"><span>Sale cap per transaction (₹)</span><input type="number" inputmode="numeric" min="0" data-input="saleCap" value="${w.saleCapRs}"></label>` : ''}

    <div class="amount num ${w.amount ? '' : 'placeholder'}"><span class="cur">₹</span>${esc(w.amount ? groupAmount(w.amount) : groupAmount(String(res.spend.amountPaise / 100)))}</div>
    ${bestBar}
    <div class="chips" style="justify-content:center; margin-bottom:8px">${[100, 500, 1000, 2000, 5000].map((v) => `<button class="chip" data-action="quick" data-v="${v}">₹${v.toLocaleString('en-IN')}</button>`).join('')}</div>
    <div class="keypad">${keys}</div>
    </div><div class="split-side">
    <h2 id="reco">${res.preview ? 'Suggested card' : 'Recommendation'}</h2>
    ${recoNote}
    ${results}
    </div></div>`;
}

function unparsedList() {
  const list = app.state.inbox?.unparsed || [];
  if (!list.length) return '';
  return `<div class="card" style="margin-bottom:12px">
    ${list
      .slice(0, 10)
      .map(
        (u, i) => `<div class="list-item" style="align-items:flex-start">
          <div class="grow">
            <div class="ellipsis"><strong>${esc(u.subject || '(no subject)')}</strong></div>
            <div class="small muted">${esc(u.from)} · ${u.received_at ? fmtDateTime(u.received_at) : ''} · ${esc(u.reason)}</div>
            <div class="small faint redacted">${esc(H.redactAlert(u.snippet).slice(0, 220))}…</div>
          </div>
          <button class="btn sm" data-action="copy-unparsed" data-i="${i}">Copy</button>
        </div>`,
      )
      .join('')}
    ${list.length > 10 ? `<div class="small muted" style="padding:8px 0">+ ${list.length - 10} more, included in Copy all.</div>` : ''}
    <button class="btn sm block" style="margin-top:8px" data-action="copy-unparsed-all">Copy all ${list.length}${(app.state.inbox?.unparsedCount || 0) > list.length ? ` of ${app.state.inbox.unparsedCount}` : ''}, grouped (redacted)</button>
    <div class="small faint" style="margin-top:6px">Copies replace every digit with # and hide e-mail/UPI names, so they're safe to share for a parser fix.</div>
  </div>`;
}

function viewInbox() {
  const ib = E.inboxItems(app.state, app.rules, opts());
  const untagged = ib.untaggedCurrent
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
    <h2>Untagged ••${esc(smLast4())} payments this cycle (${ib.untaggedCurrent.length})</h2>
    <div class="card">${untagged || '<p class="empty">Nothing to tag this cycle.</p>'}
      ${
        ib.untaggedCurrent.length > 1
          ? `<div class="btns"><button class="btn sm" data-action="tag-all" data-scope="current" data-channel="upi_supermoney">All via super.money</button><button class="btn sm" data-action="tag-all" data-scope="current" data-channel="upi_other">All other UPI / POS</button></div>`
          : ''
      }
    </div>
    ${
      ib.untaggedOlder.length
        ? `<h2>Older cycles (${ib.untaggedOlder.length})</h2>
          <div class="card stack">
            <div class="small muted">These are from past statement cycles. They don't change this cycle's unlock meter, so tagging is only for your records.</div>
            <div class="btns" style="margin-top:0"><button class="btn sm" data-action="tag-all" data-scope="older" data-channel="upi_supermoney">Tag all super.money</button><button class="btn sm" data-action="tag-all" data-scope="older" data-channel="upi_other">Tag all other UPI / POS</button></div>
          </div>`
        : ''
    }
    <h2>Pending over 24 hours (${ib.stale.length})</h2>
    <div class="card">${stale || '<p class="empty">No stale logs.</p>'}</div>
    <h2>Unparsed emails</h2>
    ${unparsedList()}
    <div class="card"><div class="row between"><span>${ib.unparsedCount ? `${ib.unparsedCount} alert email(s) could not be read.` : 'Every alert email was read.'}</span>${ib.unparsedCount ? '<span class="tag warn">check Sheet</span>' : ''}</div>
      <div class="small muted" style="margin-top:6px">Open the <em>Unparsed</em> tab in the CardBrain Ledger sheet to see them.</div></div>
    <h2>Paste a bank SMS</h2>
    <div class="card stack">
      <textarea rows="3" data-input="sms" placeholder="Paste a card alert SMS to add it" ${isDemo() || !isConfigured() ? 'disabled' : ''}></textarea>
      <button class="btn block" data-action="sms" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Send SMS to ledger</button>
    </div>`;
}

// ------------------------------------------------------------------ settings: health check

const HC_ICON = { ok: '✓', info: 'i', warn: '!', bad: '×' };

function healthNow() {
  return H.healthReport(app.state, app.rules, { now: Date.now(), connected: isConfigured(), demo: isDemo() });
}

function healthBlock() {
  const rep = healthNow();
  const rows = rep.cards
    .map(
      (c) => `<div class="hc-row" data-bank="${esc(c.bank)}"><span class="bank-dot"></span><span class="grow ellipsis">${esc(c.short)}</span>
        <span class="num">${c.alerts30}</span><span class="num">${c.alerts120}</span><span>${c.lastAlert ? fmtDate(c.lastAlert) : '—'}</span><span>${c.availKnown ? '✓' : '—'}</span></div>`,
    )
    .join('');
  return `<h2>Health check</h2>
    <div class="card health">
      ${rep.items.map((i) => `<div class="hc hc-${i.level}"><span class="hc-ic" aria-hidden="true">${HC_ICON[i.level]}</span><div class="grow"><div>${esc(i.title)}</div>${i.detail ? `<div class="small muted">${esc(i.detail)}</div>` : ''}</div></div>`).join('')}
      <details class="hc-cards"><summary>Alerts per card</summary>
        <div class="hc-row hc-head"><span></span><span class="grow">Card</span><span>30d</span><span>120d</span><span>Last</span><span>Limit</span></div>
        ${rows}
      </details>
      <div class="btns"><button class="btn sm" data-action="copy-health">Copy report</button><button class="btn sm" data-action="force-sync" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Re-check</button></div>
      <div class="small faint" style="margin-top:8px">The copied report has counts and card names only: no amounts, card numbers or merchants.</div>
    </div>`;
}

async function copyText(text, msg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg);
  } catch {
    // Clipboard blocked: show the text so it can be copied by hand
    const w = window.open('', '_blank');
    if (w) w.document.body.innerText = text;
    else toast('Copy failed');
  }
}

function unparsedText(u) {
  return H.redactAlert(`From: ${u.from}\nSubject: ${u.subject}\nReason: ${u.reason}\n${u.snippet}`);
}

// ------------------------------------------------------------------ settings: security

let bioAvailable = false;
Lock.biometricAvailable().then((v) => (bioAvailable = v));

function securityBlock() {
  const lock = Lock.readLock();
  const s = app.pinSetup;
  if (s) {
    const title = s.step === 'remove' ? 'Enter your current PIN to remove it' : s.step === 'confirm' ? 'Enter the same PIN again' : 'Choose a 4 to 6 digit PIN';
    return `<form class="stack" data-form="pin" autocomplete="off" style="padding-top:12px; border-top:1px solid var(--glass-line-soft)">
      <label class="field"><span>${title}</span><input type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" name="pin" autofocus></label>
      ${app.lockMsg ? `<div class="small" style="color:var(--bad)">${esc(app.lockMsg)}</div>` : ''}
      <div class="btns" style="margin-top:0"><button class="btn primary" type="submit">${s.step === 'remove' ? 'Remove PIN' : 'Continue'}</button><button class="btn ghost" type="button" data-action="pin-cancel">Cancel</button></div>
    </form>`;
  }
  if (!lock) {
    return `<div class="switch"><div><div>App lock</div><div class="small muted">Ask for a PIN when CardBrain opens.</div></div><button class="btn sm" data-action="pin-new">Set PIN</button></div>`;
  }
  const after = lock.afterMin ?? 1;
  return `
    <div class="switch"><div><div>App lock is on</div><div class="small muted">${lock.len || 4}-digit PIN</div></div>
      <div class="row" style="gap:6px"><button class="btn sm" data-action="pin-new">Change</button><button class="btn sm ghost" data-action="pin-remove">Remove</button></div></div>
    <div class="switch"><div><div>Lock again after</div><div class="small muted">Time in the background</div></div>
      <select data-input="relock" style="width:auto">${[[0, 'Immediately'], [1, '1 minute'], [5, '5 minutes'], [30, '30 minutes']].map(([v, l]) => `<option value="${v}" ${after === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    ${
      bioAvailable
        ? `<div class="switch"><div><div>Fingerprint / face unlock</div><div class="small muted">Uses this phone's screen lock</div></div><input type="checkbox" data-action="bio-toggle" ${lock.bio ? 'checked' : ''}></div>`
        : ''
    }
    <div class="small faint" style="padding-top:6px">The lock hides the app; it does not encrypt data stored on this device.</div>`;
}

async function submitPin(form) {
  const pin = form.querySelector('[name=pin]').value.trim();
  const s = app.pinSetup;
  app.lockMsg = '';
  if (s.step === 'remove') {
    if (await Lock.removePin(pin)) {
      app.pinSetup = null;
      toast('App lock removed');
    } else app.lockMsg = 'Wrong PIN';
  } else if (s.step === 'new') {
    if (!Lock.validPin(pin)) app.lockMsg = 'Use 4 to 6 digits';
    else app.pinSetup = { step: 'confirm', first: pin };
  } else if (s.step === 'confirm') {
    if (pin !== s.first) {
      app.pinSetup = { step: 'new' };
      app.lockMsg = "PINs didn't match. Try again.";
    } else {
      await Lock.setPin(pin, { afterMin: Lock.readLock()?.afterMin ?? 1 });
      app.pinSetup = null;
      toast('App lock is on');
    }
  }
  render();
}

// ------------------------------------------------------------------ notes and "always use this category"

/** Normalised merchant key used to match the same payee across payments (same as the backend rules). */
const merchantKey = (t) => String(t.merchant_raw || t.merchant || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** After you re-categorise a payment, offer to apply it to this payee's other payments and to future alerts. */
function ruleOffer(t) {
  const edit = app.lastCategoryEdit;
  if (!edit || edit.txnId !== t.txn_id) return '';
  const cat = E.normCategory(edit.category);
  const key = merchantKey(t);
  if (cat === 'other' || key.length < 4) return '';
  const others = app.state.txns.filter((x) => x && x.txn_id !== t.txn_id && merchantKey(x) === key && E.normCategory(x.category) !== cat).length;
  const name = t.merchant || t.merchant_raw;
  return `<button class="btn sm primary block" data-action="always-category" data-id="${esc(t.txn_id)}" data-category="${esc(cat)}">
    Always use ${esc(prettyCat(cat))} for ${esc(name)}${others ? ` (${others} more payment${others === 1 ? '' : 's'})` : ''}</button>
    <div class="small faint">Also teaches the backend, so future ${esc(name)} payments arrive as ${esc(prettyCat(cat))}.</div>`;
}

async function alwaysCategory(txnId, category) {
  const t = app.state.txns.find((x) => x.txn_id === txnId);
  if (!t) return;
  const key = merchantKey(t);
  const now = new Date().toISOString();
  let n = 0;
  for (const x of app.state.txns) {
    if (!x || merchantKey(x) !== key || E.normCategory(x.category) === category) continue;
    x.category = category;
    x.updated_at = now;
    enqueue('update', { txn_id: x.txn_id, patch: { category } });
    n += 1;
  }
  // Backend merchant rule: contains-match on the raw payee name, checked before the general rules.
  enqueue('rule', { rule: { priority: 5, pattern: String(t.merchant_raw || t.merchant).trim(), match: 'contains', merchant: t.merchant || t.merchant_raw, category, channel_hint: '' } });
  app.lastCategoryEdit = null;
  await saveState();
  toast(`${prettyCat(category)} for ${t.merchant || t.merchant_raw}: ${n} payment${n === 1 ? '' : 's'} updated, future ones too`);
  render();
  sync();
}

// ------------------------------------------------------------------ activity (search, filters, export)

function activityRows() {
  return L.filterTxns(app.state.txns, app.rules, app.filter, new Date());
}

function txnRow(t, opts) {
  const acct = E.accountById(app.rules, t.account_id);
  const amt = t.amount_paise === '' || t.amount_paise == null ? null : Number(t.amount_paise);
  const open = app.openTxn === t.txn_id;
  const status = t.status || 'confirmed';
  const cats = app.rules.categories.map((c) => `<option value="${c}" ${c === E.normCategory(t.category) ? 'selected' : ''}>${c.replace(/_/g, ' ')}</option>`).join('');
  return `<div class="txn ${open ? 'open' : ''} ${status === 'declined' ? 'declined' : ''}" data-bank="${esc(acct?.bank || '')}">
    <button class="txn-main" data-action="txn-open" data-id="${esc(t.txn_id)}" aria-expanded="${open}">
      <span class="txn-ic">${esc(String(t.merchant || t.merchant_raw || '?').trim().charAt(0).toUpperCase())}</span>
      <span class="grow">
        <span class="txn-name ellipsis">${esc(t.merchant || t.merchant_raw || 'Unknown')}</span>
        ${t.note && !/^(Forex: INR amount is an estimate|marked as already used|Refund)$/.test(t.note) ? `<span class="txn-note ellipsis">“${esc(t.note)}”</span>` : ''}
        <span class="txn-sub ellipsis"><span class="bank-dot"></span>${esc(acct?.short || t.account_id)} <span class="last4">••${esc(t.card_last4 || '')}</span> · ${esc(E.normCategory(t.category).replace(/_/g, ' '))}</span>
      </span>
      <span class="txn-right">${status !== 'confirmed' ? `<span class="tag ${status === 'pending' ? 'warn' : 'bad'}">${status}</span>` : ''}<span class="txn-time">${opts?.withDate ? `${fmtDate(t.txn_ts)}, ` : ''}${fmtTime(t.txn_ts)}</span><span class="txn-amt num ${amt != null && amt < 0 ? 'pos' : ''}">${amt == null ? `${esc(t.currency || '')} ${t.fx_amount != null ? (Number(t.fx_amount) / 100).toFixed(2) : ''}` : money(-amt, { sign: amt < 0 })}</span></span>
    </button>
    ${
      open
        ? `<div class="txn-detail stack">
            <div class="kv small">
              <span class="k">When</span><span>${fmtDateTime(t.txn_ts)}</span>
              <span class="k">Raw merchant</span><span class="ellipsis">${esc(t.merchant_raw || '—')}</span>
              <span class="k">Channel</span><span>${esc(t.channel || '—')}</span>
              <span class="k">Source</span><span>${esc(t.source || '—')}</span>
              ${t.note ? `<span class="k">Note</span><span>${esc(t.note)}</span>` : ''}
            </div>
            <label class="field"><span>What was this for?</span>
              <div class="row" style="gap:8px"><input type="text" class="grow" maxlength="120" data-txn-note="${esc(t.txn_id)}" value="${esc(t.note || '')}" placeholder="e.g. milk and eggs, Diwali gift"><button class="btn sm" data-action="save-note" data-id="${esc(t.txn_id)}">Save</button></div>
            </label>
            <label class="field"><span>Category</span><select data-txn-category="${esc(t.txn_id)}">${cats}</select></label>
            ${ruleOffer(t)}
            <div class="btns">
              ${status !== 'confirmed' ? `<button class="btn sm primary" data-action="status" data-id="${esc(t.txn_id)}" data-status="confirmed">Mark confirmed</button>` : ''}
              ${status !== 'declined' ? `<button class="btn sm" data-action="status" data-id="${esc(t.txn_id)}" data-status="declined">Mark declined</button>` : ''}
            </div>
          </div>`
        : ''
    }
  </div>`;
}

function viewActivity() {
  const f = app.filter;
  const rows = activityRows();
  const sum = L.summarize(rows);
  const groups = L.groupByDay(rows.slice(0, app.activityLimit));
  const cards = app.rules.accounts.map((a) => `<option value="${a.id}" ${f.accountId === a.id ? 'selected' : ''}>${esc(a.short)} ••${esc(a.last4[0])}</option>`).join('');
  const cats = app.rules.categories.map((c) => `<option value="${c}" ${f.category === c ? 'selected' : ''}>${c.replace(/_/g, ' ')}</option>`).join('');
  const chip = (key, val, label) => `<button class="chip ${f[key] === val ? 'on' : ''}" data-action="filter" data-key="${key}" data-val="${val}">${label}</button>`;
  const anyFilter = f.q || f.accountId || f.category || f.status !== 'all' || f.range !== '90d';
  return `
    <div class="search">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      <input type="search" data-input="q" value="${esc(f.q)}" placeholder="Search merchant, card, note, or >500" aria-label="Search transactions" autocomplete="off">
    </div>
    <div class="filters">
      <div class="chips">${L.RANGES.map(([v, l]) => chip('range', v, l)).join('')}</div>
      <div class="chips">${chip('status', 'all', 'Any status')}${chip('status', 'confirmed', 'Confirmed')}${chip('status', 'pending', 'Pending')}${chip('status', 'declined', 'Declined')}</div>
      <div class="row" style="gap:8px">
        <select data-filter="accountId" aria-label="Card"><option value="">All cards</option>${cards}</select>
        <select data-filter="category" aria-label="Category"><option value="">All categories</option>${cats}</select>
        <select data-filter="sort" aria-label="Sort" style="max-width:118px">
          ${[['new', 'Newest'], ['old', 'Oldest'], ['high', 'Largest'], ['low', 'Smallest']].map(([v, l]) => `<option value="${v}" ${f.sort === v ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </div>
    </div>

    <div class="card summary">
      <div><div class="small muted">Spent</div><div class="big num">${money(sum.spendPaise)}</div></div>
      <div><div class="small muted">Refunds</div><div class="big num">${money(sum.refundPaise)}</div></div>
      <div><div class="small muted">Transactions</div><div class="big num">${sum.count}</div></div>
      <div class="summary-actions">
        <button class="btn sm" data-action="export-csv" ${rows.length ? '' : 'disabled'}>Export CSV</button>
        ${anyFilter ? '<button class="btn sm ghost" data-action="filter-reset">Clear filters</button>' : ''}
      </div>
    </div>

    ${
      groups.length
        ? groups
            .map(
              (g) => `<h2 class="day"><span>${fmtYmd(g.day)}</span><span class="num">${money(g.totalPaise)}</span></h2>
              <div class="card txns">${g.rows.map(txnRow).join('')}</div>`,
            )
            .join('')
        : '<p class="empty">No transactions match.</p>'
    }
    ${rows.length > app.activityLimit ? `<button class="btn block" style="margin-top:12px" data-action="more">Show more (${rows.length - app.activityLimit} left)</button>` : ''}`;
}

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const stamp = () => L.istYmd(Date.now());

function exportCsv(rows) {
  download(`cardbrain-${stamp()}.csv`, '﻿' + L.toCsv(rows, app.rules), 'text/csv;charset=utf-8');
  toast(`Exported ${rows.length} transactions`);
}

function exportBackup() {
  const settings = {
    config: localConfig(),
    theme: localStorage.getItem('cb.theme'),
    paid: JSON.parse(localStorage.getItem(LS.paid) || '[]'),
    demo: isDemo(),
  };
  const b = L.makeBackup({ state: app.state, queue: app.queue, settings }, Date.now());
  download(`cardbrain-backup-${stamp()}.json`, JSON.stringify(b), 'application/json');
  toast('Backup downloaded (no URL or token inside)');
}

async function restoreBackup(file) {
  try {
    const b = L.parseBackup(await file.text());
    if (!confirm(`Restore ${b.state.txns.length} transactions from ${fmtDateTime(b.exportedAt)}? This replaces the copy on this device. Your Google Sheet is not changed.`)) return;
    localStorage.setItem(LS.demo, b.settings?.demo ? '1' : '0');
    app.state = b.state;
    app.queue = b.queue || [];
    if (b.settings?.config) localStorage.setItem(LS.config, JSON.stringify(b.settings.config));
    if (b.settings?.paid) localStorage.setItem(LS.paid, JSON.stringify(b.settings.paid));
    if (b.settings?.theme) window.cbTheme?.set(b.settings.theme);
    await saveState();
    await saveQueue();
    toast('Backup restored');
    render();
    sync();
  } catch (e) {
    toast(`Restore failed: ${e.message}`);
  }
}

function statementLine(a) {
  const s = a.statement;
  const b = a.bill;
  if (b && b.status !== 'none' && b.statementDate && (b.exact || !s?.pending)) {
    const paidNow = b.status === 'paid' || paidSet().has(b.statementKey);
    const amt = `${b.exact ? '' : '≈'}${money(b.duePaise)}`;
    const tag = paidNow ? '<span class="tag good">paid</span>' : `<span class="tag ${b.daysLeft <= 2 ? 'bad' : b.daysLeft <= DUE_SOON_DAYS ? 'warn' : ''}">${dueText(b.daysLeft)}</span>`;
    return `<div class="row between small"><span class="muted">Bill <strong class="num">${amt}</strong>${b.minDuePaise ? ` (min ${money(b.minDuePaise)})` : ''} · pay by <strong>${fmtYmd(b.dueDate)}</strong>${b.paidPaise > 0 && !paidNow ? ` · paid ${money(b.paidPaise)}` : ''}</span>${tag}</div>`;
  }
  if (b && b.status === 'none' && s && !s.pending) {
    return `<div class="row between small"><span class="muted">No bill this cycle · next statement ${fmtYmd(s.nextStatementDate)} <span class="faint">(${ordinal(a.stmtDay)})</span></span></div>`;
  }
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
    `<h2>Cards (${app.rules.accounts.reduce((n, a) => n + a.last4.length, 0)} physical · ${app.rules.accounts.length} accounts) · total limit ${money(app.rules.totalCreditLimitPaise)}</h2><div class="vault-grid">` +
    v
      .map((a) => {
        const poolNote = a.limitPool && shownPools.has(a.limitPool) ? ' (shared)' : '';
        if (a.limitPool) shownPools.add(a.limitPool);
        const availFrac = a.avail && a.limitPaise ? a.avail.availPaise / a.limitPaise : null;
        return `<div class="card vault-card">
          <div class="cardface" data-bank="${esc(a.bank)}">
            <div class="cf-top">
              <div><div class="cf-name">${esc(a.name)}</div><div class="cf-sub">${a.network ? `${esc(a.network)} · ` : ''}${a.type === 'debit' ? 'Debit' : 'Credit'}</div></div>
              <span class="emv" aria-hidden="true"></span>
            </div>
            <div class="cf-bottom">
              <span class="cf-num">•••• ${esc(a.last4[0])}</span>
              ${a.expiry ? `<span class="cf-sub">VALID THRU <strong>${esc(a.expiry)}</strong></span>` : ''}
            </div>
          </div>
          <div class="details stack">
          <div class="chips">${[...a.last4, ...a.aliases].map((l) => `<button class="chip" data-action="copy" data-v="${esc(l)}" title="Copy last 4">••<span class="last4">${esc(l)}</span> ⧉</button>`).join('')}${a.expirySoon ? `<span class="tag ${a.expiresInDays < 90 ? 'bad' : 'warn'}" style="align-self:center">expires in ${Math.max(0, Math.round(a.expiresInDays / 30))} mo</span>` : ''}</div>
          ${
            a.limitPaise
              ? `<div><div class="row between small"><span class="muted">Available${poolNote}</span><span class="num">${a.avail ? `${a.avail.estimated ? '≈' : ''}${money(a.avail.availPaise)}` : '—'} / ${money(a.limitPaise)}</span></div>${availFrac != null ? bar(availFrac, availFrac < 0.2 ? 'bad' : '') : ''}${a.avail ? `<div class="small faint">${a.avail.estimated ? 'estimated: limit minus spends since the last statement (and the last bill until its due date)' : `as of ${fmtDateTime(a.avail.asOf)}`}</div>` : ''}</div>`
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
            a.fee.annualPaise && a.fee.waiverSpendPaise
              ? `<div><div class="row between small"><span class="muted">Fee waiver (${money(a.fee.annualPaise)}) ${esc(a.fee.yearKey)}</span><span class="num">${money(a.fee.yearSpendPaise)} / ${money(a.fee.waiverSpendPaise)}</span></div>${bar(a.fee.progress, a.fee.progress >= 1 ? '' : 'warn')}</div>`
              : `<div class="small muted">${a.fee.note ? esc(a.fee.note) : a.fee.annualPaise ? `Annual fee ${money(a.fee.annualPaise)}` : 'Lifetime free'}</div>`
          }
          ${(a.perks || []).length ? `<details class="small"><summary class="muted">Offers &amp; perks (${a.perks.length})</summary>${a.perks.map((p) => `<div>• ${esc(p.label)}</div>`).join('')}${a.asOf ? `<div class="faint">From the bank's terms, ${esc(a.asOf)}.</div>` : ''}</details>` : ''}
          </div>
        </div>`;
      })
      .join('') +
    '</div>'
  );
}

/** Banks in the card picker, most popular first. Alerts are read automatically only for banks with a parser. */
const BANKS = [
  ['HDFC', 'HDFC Bank'], ['SBI', 'SBI Card'], ['ICICI', 'ICICI Bank'], ['AXIS', 'Axis Bank'], ['KOTAK', 'Kotak Mahindra'],
  ['IDFC', 'IDFC FIRST'], ['AU', 'AU Bank'], ['INDUSIND', 'IndusInd'], ['AMEX', 'American Express'], ['HSBC', 'HSBC'],
  ['SC', 'Standard Chartered'], ['YES', 'YES Bank'], ['RBL', 'RBL Bank'], ['FEDERAL', 'Federal Bank'], ['BOB', 'Bank of Baroda'], ['PNB', 'Punjab National Bank'], ['UNION', 'Union Bank of India'], ['ONECARD', 'OneCard'],
];
const ALERT_BANKS = ['AXIS', 'SBI', 'HDFC', 'ICICI'];

/** Card types a user can pick: the catalog (the owner's own entries stay out of it). */
function pickableTypes() {
  return app.baseRules.accounts.filter((a) => a.catalog);
}

/** What a card type earns, in one short line per offer. */
function typePreview(t) {
  if (!t) return '';
  const where = (b) => {
    const names = [...(b.merchants || []), ...(b.categories || []).map((c) => c.replace(/_/g, ' '))];
    const missing = names.filter((n) => !b.label.toLowerCase().includes(n.toLowerCase()));
    return missing.length ? ` <span class="muted">· ${esc(names.join(', '))}</span>` : '';
  };
  const lines = t.buckets.filter((b) => b.rate > 0 || b.stepPaise).map((b) => esc(b.label) + where(b) + (b.capPaise ? ` <span class="faint">(up to ${money(b.capPaise)} ${PERIOD_WORD[b.period] || ''})</span>` : ''));
  const perks = (t.perks || []).map((p) => esc(p.label));
  const fee = t.fee?.annualPaise ? `Fee ${money(t.fee.annualPaise)}/yr${t.fee.waiverSpendPaise ? `, waived on ${money(t.fee.waiverSpendPaise)} spend` : ''}` : t.fee?.note ? esc(t.fee.note) : '';
  const charges = (t.fees || []).map((f) => esc(f.label));
  const changes = [...(t.changes || [])].sort((a, b) => String(b.effective).localeCompare(String(a.effective))).slice(0, 3);
  return `<div class="card stack small" style="background:transparent">
    <div><strong>${esc(t.name)}</strong>${t.network ? ` <span class="muted">· ${esc(t.network)}</span>` : ''}</div>
    ${lines.length ? `<div><div class="muted">Rewards</div>${lines.map((l) => `<div>• ${l}</div>`).join('')}</div>` : '<div class="muted">No rewards on spends.</div>'}
    ${perks.length ? `<div><div class="muted">Offers &amp; perks</div>${perks.map((l) => `<div>• ${l}</div>`).join('')}</div>` : ''}
    ${charges.length ? `<details><summary class="muted">Extra charges (${charges.length})</summary>${charges.map((l) => `<div>• ${l}</div>`).join('')}</details>` : ''}
    ${changes.length ? `<details><summary class="muted">Recent rule changes (${changes.length})</summary>${changes.map((c) => `<div>• ${esc(c.effective)}: ${esc(c.summary)}</div>`).join('')}</details>` : ''}
    ${fee ? `<div class="muted">${fee}</div>` : ''}
    ${t.verifiedAt || t.asOf ? `<div class="faint">Checked against the bank's official terms${t.verifiedAt ? ` on ${esc(t.verifiedAt)}` : ''}${t.asOf ? ` (terms ${esc(t.asOf)})` : ''}${t.confidence === 'low' ? ' · some details unconfirmed' : ''}.</div>` : ''}
  </div>`;
}
const PERIOD_WORD = { cal_month: 'a month', cal_quarter: 'a quarter', stmt_cycle: 'a statement', stmt_quarter: 'a statement quarter', card_year: 'a card year' };

/** Keep what the user typed in the card form across a re-render (picking a bank or type re-renders). */
function keepCardDraft() {
  const form = document.querySelector('[data-form=card]');
  if (form) app.cardDraft = { ...app.cardDraft, ...Object.fromEntries(new FormData(form)) };
}

const DISMISSED = 'cb.dismissedCards';
const dismissedCards = () => new Set(JSON.parse(localStorage.getItem(DISMISSED) || '[]'));
const typeShort = (t) => t?.short || String(t?.name || '').replace(/\s+(?:Credit|Debit) Card.*$/i, '');

/** Cards seen in Gmail but not added yet, each with a best-guess type and what is still missing. */
function foundCards() {
  const dismissed = dismissedCards();
  const types = pickableTypes();
  const have = app.state.profile?.accounts || {};
  const used = new Set();
  return (app.state.discovered || [])
    .filter((c) => !dismissed.has(`${c.bank}:${c.last4}`))
    .map((c) => {
      const g = E.guessCardType(types, c.bank, c.kind, c.hint);
      const type = types.find((t) => t.id === g.id) || null;
      const clash = !type || !!have[type.id] || used.has(type.id);
      const ready = !!type && !clash && (g.guessed || c.kind === 'debit') && (c.kind === 'debit' || !!c.stmtDay);
      if (ready) used.add(type.id);
      return { ...c, key: `${c.bank}:${c.last4}`, type, guessed: g.guessed, ready };
    });
}

function foundBlock() {
  if (!isGoogle() || app.cardEdit) return '';
  const found = foundCards();
  const busy = app.backfill && !/complete|failed|Paused/.test(app.backfill.status);
  const nCards = Object.keys(app.state.profile?.accounts || {}).length;
  const status = app.backfill ? `<div class="small muted">${esc(app.backfill.status)}</div>` : '';
  if (!found.length) {
    if (nCards && !app.discoverAsked) return '';
    return `<div class="card stack found">
      <div><strong>${app.discoverRan ? 'No new cards found' : 'Find my cards automatically?'}</strong></div>
      <div class="small muted">${
        app.discoverRan
          ? 'No alert e-mails from cards you haven\'t added yet. Add any other card below.'
          : 'CardBrain reads the last 120 days of Axis, SBI, HDFC and ICICI alert e-mails on this phone and lists every credit and debit card it sees. You check each one before it is added. Other banks: add them below.'
      }</div>
      ${status}
      ${app.discoverRan ? '' : `<button class="btn primary block" data-action="card-discover" ${busy ? 'disabled' : ''}>${busy ? 'Looking…' : 'Find my cards'}</button>`}
    </div>`;
  }
  const ready = found.filter((c) => c.ready);
  const bankName = (b) => (b === 'AXIS' ? 'Axis' : b);
  const rows = found
    .map((c) => {
      const what = c.type && c.guessed ? esc(c.type.name) : c.kind === 'debit' ? 'Debit card' : 'Card type not named in the e-mails: pick it';
      const stmt = c.kind === 'debit' ? '' : c.stmtDay ? ` · statement ${c.stmtDayFrom === 'statement_date' ? 'on' : '≈'} the ${ordinal(c.stmtDay)}` : ' · statement day: enter it';
      return `<div class="list-item"><div class="grow"><strong>${esc(bankName(c.bank))} ${c.kind} card <span class="last4">••${esc(c.last4)}</span></strong>
          <div class="small ${c.type && c.guessed ? '' : 'muted'}">${what}</div>
          <div class="small muted">${c.alerts} alert${c.alerts === 1 ? '' : 's'}${c.statements ? ` · ${c.statements} statement${c.statements === 1 ? '' : 's'}` : ''}${c.lastAt ? ` · last ${fmtDate(c.lastAt)}` : ''}${stmt}</div></div>
        <button class="btn sm" data-action="card-found-setup" data-key="${esc(c.key)}">Check</button>
        <button class="btn sm ghost" data-action="card-found-dismiss" data-key="${esc(c.key)}" aria-label="Not my card">Not mine</button></div>`;
    })
    .join('');
  return `<div class="card stack found">
      <div><strong>Found in your Gmail</strong> <span class="tag">${found.length}</span></div>
      <div class="small muted">Card types and statement days are read from your e-mails. ≈ means a guess from the e-mail date: tap Check to change anything.</div>
      ${rows}
      ${status}
      ${ready.length ? `<button class="btn primary block" data-action="card-found-all">${ready.length === found.length ? (ready.length === 1 ? 'Add this card' : `Add all ${ready.length} cards`) : `Add the ${ready.length === 1 ? 'ready card' : `${ready.length} ready cards`}`}</button>` : ''}
      ${ready.length < found.length ? '<div class="small muted">Tap Check to pick the card type or enter the statement day, then Add card.</div>' : ''}
    </div>`;
}

/** Settings > My cards: only for users whose cards are saved with their data (Google sign-in or their own Sheet). */
function myCardsBlock() {
  if (isDemo() || !isConfigured() || app.state.profileSource !== 'sheet') return '';
  const profile = app.state.profile || { accounts: {} };
  const mine = Object.entries(profile.accounts || {});
  const editing = app.cardEdit && profile.accounts?.[app.cardEdit] ? app.cardEdit : null;
  const cur = editing ? profile.accounts[editing] : app.cardDraft || {};
  const types = pickableTypes();
  const pick = app.cardPick || {};
  const editType = editing ? app.baseRules.accounts.find((a) => a.id === editing) : null;
  const bank = editing ? editType?.bank : pick.bank;
  const kind = editing ? editType?.type : pick.kind;
  const typeId = editing ? editing : pick.id;
  const chosen = types.find((a) => a.id === typeId && a.bank === bank && a.type === kind) || (editing ? editType : null);
  const list = mine.length
    ? mine
        .map(
          ([id, a]) => `<div class="list-item"><div class="grow"><strong>${esc(a.name)}</strong> <span class="last4 muted small">••${esc((a.last4 || []).join(', ••'))}</span>
            <div class="small muted">${a.stmtDay ? `Statement on the ${ordinal(a.stmtDay)} · pay within ${a.dueOffsetDays ?? 20} days` : 'Debit card'}${a.limitPaise ? ` · limit ${money(a.limitPaise)}` : ''}</div></div>
            <button class="btn sm" data-action="card-edit" data-id="${esc(id)}">Edit</button>
            <button class="btn sm ghost" data-action="card-remove" data-id="${esc(id)}">Remove</button></div>`,
        )
        .join('')
    : '<div class="small muted">No cards yet. Add each credit or debit card whose alerts come to your Gmail.</div>';

  let steps;
  if (editing) {
    steps = `<div class="small muted">${esc(BANKS.find((b) => b[0] === bank)?.[1] || bank)} · ${kind === 'debit' ? 'Debit' : 'Credit'} · ${esc(editType?.name || '')}</div>`;
  } else {
    const banksWithCards = BANKS.filter(([b]) => types.some((t) => t.bank === b));
    const step1 = `<div class="field"><span>1. Bank</span><div class="chips">${banksWithCards
      .map(([b, label]) => `<button type="button" class="chip ${bank === b ? 'on' : ''}" data-action="card-bank" data-bank="${b}">${esc(label)}</button>`)
      .join('')}</div></div>`;
    const kinds = bank ? ['credit', 'debit'].filter((k) => types.some((t) => t.bank === bank && t.type === k)) : [];
    const step2 = bank
      ? `<div class="field"><span>2. Credit or debit card?</span><div class="seg glass">${kinds
          .map((k) => `<button type="button" class="${kind === k ? 'on' : ''}" data-action="card-kind" data-kind="${k}">${k === 'credit' ? 'Credit card' : 'Debit card'}</button>`)
          .join('')}</div></div>`
      : '';
    const options = bank && kind
      ? types
          .filter((t) => t.bank === bank && t.type === kind)
          .sort((a, b) => /^Other /.test(a.name) - /^Other /.test(b.name) || a.name.localeCompare(b.name))
          .map((t) => {
            const have = !!profile.accounts?.[t.id];
            return `<option value="${esc(t.id)}" ${t.id === typeId ? 'selected' : ''} ${have ? 'disabled' : ''}>${esc(t.name)}${have ? ' (added)' : ''}</option>`;
          })
          .join('')
      : '';
    const step3 = bank && kind
      ? `<label class="field"><span>3. Which ${kind} card?</span><select name="id" data-card-type><option value="">Choose your card…</option>${options}</select></label>`
      : '';
    const alertNote = bank && !ALERT_BANKS.includes(bank)
      ? `<div class="small" style="color:var(--warn-text)">CardBrain can't read ${esc(BANKS.find((b) => b[0] === bank)?.[1] || bank)} alert e-mails yet. Its rewards and offers still count in suggestions; add its spends by hand with Log for now.</div>`
      : '';
    steps = step1 + step2 + step3 + alertNote;
  }
  const credit = (chosen?.type || kind) !== 'debit';
  const details = chosen
    ? `${typePreview(chosen)}
      <label class="field"><span>Your name for it</span><input name="name" maxlength="40" placeholder="e.g. My shopping card" value="${esc(cur.name || '')}"></label>
      <label class="field"><span>Last 4 digits (add-on cards: separate with commas)</span><input name="last4" inputmode="numeric" placeholder="1234" value="${esc(Array.isArray(cur.last4) ? cur.last4.join(', ') : cur.last4 || '')}"></label>
      ${
        credit
          ? `<div class="row" style="gap:8px">
        <label class="field grow"><span>Statement day</span><input name="stmtDay" type="number" inputmode="numeric" min="1" max="31" placeholder="e.g. 15" value="${esc(cur.stmtDay ?? '')}"></label>
        <label class="field grow"><span>Days to pay after it</span><input name="dueOffsetDays" type="number" inputmode="numeric" min="0" max="60" placeholder="${esc(chosen.dueOffsetDays ?? 20)}" value="${esc(cur.dueOffsetDays ?? '')}"></label>
      </div>
      <label class="field"><span>Credit limit ₹ (optional)</span><input name="limitRupees" inputmode="numeric" placeholder="1,00,000" value="${cur.limitPaise != null ? esc(String(cur.limitPaise / 100)) : esc(cur.limitRupees || '')}"></label>`
          : ''
      }
      <label class="field"><span>Expiry MM/YY (optional)</span><input name="expiry" placeholder="08/29" maxlength="5" value="${esc(cur.expiry || '')}"></label>
      <div class="small muted">${isGoogle() ? 'Saved on this phone and in your Google Drive backup.' : 'Saved in your own Google Sheet.'}</div>
      <div class="btns" style="margin-top:0"><button class="btn primary" type="submit">${editing ? 'Save changes' : 'Add card'}</button>${editing ? '<button class="btn ghost" type="button" data-action="card-cancel">Cancel</button>' : ''}</div>`
    : editing
      ? ''
      : '<div class="small muted">Can\'t find your card? Pick "Other … card": spends, bills and limits are tracked, without reward suggestions.</div>';
  const findMore = isGoogle() && mine.length && !app.discoverAsked && !foundCards().length
    ? '<button class="btn sm ghost" data-action="card-discover-ask">Find more cards in Gmail</button>'
    : '';
  return `<h2>My cards</h2>
    ${foundBlock()}
    <div class="card stack">${list}${findMore}</div>
    <form class="card stack" data-form="card" autocomplete="off">
      <div><strong>${editing ? `Edit ${esc(cur.name)}` : app.cardFrom && cur.last4 === app.cardFrom.last4 ? `Add your ${esc(app.cardFrom.label)}` : 'Add a card'}</strong></div>
      ${steps}
      ${details}
    </form>`;
}

async function saveProfile(profile, msg) {
  if (!navigator.onLine) return toast('You are offline. Try again when connected.');
  try {
    const j = await api('profile', { profile });
    app.state.profile = j.profile;
    app.state.profileSource = 'sheet';
    app.cardEdit = null;
    refreshRules();
    await saveState();
    toast(msg);
    render();
    sync({ full: true });
  } catch (e) {
    toast(e.message === 'unknown_action' ? 'Your backend is updating. Try again in a few minutes.' : `Not saved: ${e.message}`);
  }
}

async function submitCard(form) {
  const f = Object.fromEntries(new FormData(form));
  const id = app.cardEdit || f.id || app.cardPick?.id;
  try {
    const profile = E.profileWithCard(app.state.profile || { accounts: {} }, app.baseRules, { ...f, id });
    const bank = (app.baseRules.accounts.find((a) => a.id === id) || {}).bank;
    const wasFound = (app.state.discovered || []).some((c) => c.bank === bank && String(f.last4 || '').includes(c.last4));
    const added = wasFound ? 'Card added. Reading its past alerts…' : ALERT_BANKS.includes(bank) ? 'Card added. Run Backfill 120 days to read its past alerts.' : 'Card added. Log its spends by hand for now.';
    await saveProfile(profile, app.cardEdit ? 'Card updated' : added);
    app.cardPick = null;
    app.cardDraft = null;
  } catch (e) {
    toast(e.message);
  }
}

/** Settings > Account: Google sign-in (phone-only), or the owner's own Apps Script backend. */
function accountBlock(url, hasToken) {
  const scriptForm = `<form class="card stack" data-form="backend" autocomplete="off">
      <label class="field"><span>Apps Script /exec URL</span><input type="url" name="url" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(url)}"></label>
      <label class="field"><span>Token (Config tab, 32 characters)</span><input type="password" name="token" placeholder="${hasToken ? '•••••••• saved on this device' : 'paste token'}"></label>
      <div class="small muted">Stored only on this device. Sent only inside POST bodies, never in a URL.</div>
      <button class="btn primary block" type="submit">Save and sync</button>
    </form>`;
  if (isGoogle()) {
    const lastGmail = localStorage.getItem('cb.lastGmail');
    const lastBackup = localStorage.getItem('cb.lastBackup');
    return `<h2>Account</h2>
    <div class="card stack">
      <div><strong>Signed in with Google</strong> <span class="tag good">this phone reads your Gmail</span></div>
      <div class="small muted">Gmail checked ${lastGmail ? ago(lastGmail) : 'not yet'} · Drive backup ${lastBackup ? ago(lastBackup) : 'not yet'}.
        Your data stays on this phone, with a backup in a hidden CardBrain folder in your own Google Drive. Nobody else can see it.</div>
      <div class="btns" style="margin-top:0">
        <button class="btn primary" data-action="force-sync">Check Gmail now</button>
        <button class="btn" data-action="drive-backup">Back up now</button>
        <button class="btn ghost" data-action="google-signout">Sign out</button>
      </div>
    </div>`;
  }
  if (isConfigured()) return `<h2>Backend (Apps Script)</h2>${scriptForm}`;
  return `<h2>Account</h2>
    <div class="card stack">
      <div><strong>Sign in with Google</strong></div>
      <div class="small muted">CardBrain reads only the bank alert e-mails in your Gmail, on this phone. Your data stays on this phone and in your own Google Drive. Google will warn that the app isn't verified: tap <b>Advanced → Go to CardBrain</b>, then tick every box.</div>
      <button class="btn primary block" data-action="google-signin">Sign in with Google</button>
    </div>
    <details class="card" style="margin-top:10px"><summary class="small muted">Advanced: use your own Apps Script backend</summary>${scriptForm}</details>`;
}

/** Small line icons for the Settings menu (stroke = currentColor). */
const SET_ICON = {
  health: '<path d="M3 12h4l2-5 4 10 2-5h6"/>',
  account: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  cards: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3 10h18M7 15h4"/>',
  sync: '<path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3"/><path d="M18 3v4h-4M6 21v-4h4"/>',
  appearance: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/>',
  privacy: '<rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  data: '<path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  scoring: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  about: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
};
const setIcon = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${SET_ICON[k] || ''}</svg>`;
/** A block's own heading is replaced by the page header. */
const noTitle = (html) => html.replace(/^\s*<h2>[\s\S]*?<\/h2>/, '');

/** Settings is a menu of sections; each opens on its own page (side by side on wide screens). */
function settingsPages() {
  const cfg = E.effectiveConfig(app.rules, engineState());
  const url = localStorage.getItem(LS.url) || '';
  const hasToken = !!localStorage.getItem(LS.token);
  const rep = healthNow();
  const worst = ['bad', 'warn'].find((l) => rep.items.some((i) => i.level === l));
  const issues = rep.items.filter((i) => i.level === 'bad' || i.level === 'warn').length;
  const themeNow = window.cbTheme?.get() ?? 'noir';
  const themes = [
    ['noir', 'Noir'],
    ['auto', 'Auto'],
    ['aurora', 'Aurora'],
    ['gold', 'Gold'],
    ['frost', 'Frost'],
  ];
  const lock = Lock.readLock();
  const cardsHtml = myCardsBlock();
  const nCards = Object.keys(app.state.profile?.accounts || {}).length;
  const lastSync = localStorage.getItem('cb.lastGmail');
  const haircuts = Object.entries(cfg.haircuts)
    .map(([k, v]) => `<label class="field"><span>${esc(currencyLabel(k))}</span><input type="number" step="0.01" min="0" max="1.5" data-haircut="${k}" value="${v}"></label>`)
    .join('');
  const gates = app.rules.gates
    .map(
      (g) => `<div class="switch"><div class="grow"><div>${esc(g.label)}</div><div class="small muted">Value if met (₹)</div></div>
        <input type="number" style="width:96px" min="0" step="50" data-gate-value="${g.id}" value="${Math.round((cfg.gateValues[g.id] ?? g.defaultValuePaise ?? 0) / 100)}">
        <input type="checkbox" data-gate-on="${g.id}" ${cfg.activeGates.includes(g.id) ? 'checked' : ''} aria-label="Steer toward ${esc(g.label)}"></div>`,
    )
    .join('');
  const accountSummary = isDemo() ? 'Demo mode' : isGoogle() ? 'Signed in with Google' : isConfigured() ? 'Your Apps Script backend' : 'Not connected: sign in';

  return [
    {
      group: 'Your account',
      items: [
        { id: 'account', title: 'Account', sub: accountSummary, body: () => noTitle(accountBlock(url, hasToken)) },
        cardsHtml ? { id: 'cards', title: 'My cards', sub: nCards ? `${nCards} card${nCards > 1 ? 's' : ''}` : 'Add your cards', body: () => noTitle(cardsHtml) } : null,
        {
          id: 'sync',
          title: 'Sync & backfill',
          sub: isDemo() ? 'Demo data' : lastSync ? `Gmail checked ${ago(lastSync)}` : 'Read past alerts',
          body: () => `<div class="card">
      <div class="btns" style="margin-top:0">
        <button class="btn" data-action="force-sync" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Force sync now</button>
        <button class="btn" data-action="backfill" ${isDemo() || !isConfigured() ? 'disabled' : ''}>Backfill 120 days</button>
      </div>
      <div class="small muted" style="margin-top:8px">Force sync reads new alerts now. Backfill re-reads the last 120 days of bank e-mails (use it after adding a card).</div>
      ${app.backfill ? `<div class="small muted" style="margin-top:8px">${esc(app.backfill.status)}</div>` : ''}
      ${app.lastError ? `<div class="alert">Last sync error: ${esc(app.lastError)}</div>` : ''}
    </div>
    <div class="card" style="margin-top:10px">
      <div class="switch"><div><div>Demo mode</div><div class="small muted">Sample transactions, no account needed</div></div><input type="checkbox" data-action="demo-toggle" ${isDemo() ? 'checked' : ''}></div>
      ${isDemo() ? `<button class="btn ghost block" style="margin-top:8px" data-action="demo-reset">Regenerate demo data</button>` : ''}
    </div>`,
        },
        {
          id: 'health',
          title: 'App health',
          sub: worst ? `${issues} thing${issues > 1 ? 's' : ''} to check` : 'All good',
          tone: worst,
          body: () => noTitle(healthBlock()),
        },
      ],
    },
    {
      group: 'Preferences',
      items: [
        {
          id: 'appearance',
          title: 'Appearance',
          sub: themes.find((t) => t[0] === themeNow)?.[1] || 'Noir',
          body: () => `<div class="card">
      <div class="swatches" role="radiogroup" aria-label="Theme">
        ${themes
          .map(
            ([id, label]) => `<button class="swatch glass ${themeNow === id ? 'on' : ''}" role="radio" aria-checked="${themeNow === id}" data-action="theme" data-pick="${id}">
              <div class="sw sw-${id}"></div>${label}</button>`,
          )
          .join('')}
      </div>
      <div class="small muted" style="margin-top:10px">Auto follows your phone: Noir in dark mode, Frost in light mode.</div>
    </div>`,
        },
        {
          id: 'privacy',
          title: 'Privacy & security',
          sub: [lock ? 'PIN lock on' : 'No PIN lock', isPrivate() ? 'amounts hidden' : null].filter(Boolean).join(' · '),
          body: () => `<div class="card">
      <div class="switch"><div><div>Hide amounts</div><div class="small muted">Blurs every amount and card number. Also on the eye button at the top.</div></div><input type="checkbox" data-action="privacy" ${isPrivate() ? 'checked' : ''}></div>
      ${securityBlock()}
    </div>`,
        },
        {
          id: 'scoring',
          title: 'Rewards tuning',
          sub: cfg.activeGates.length ? `Steering toward ${cfg.activeGates.length} target${cfg.activeGates.length > 1 ? 's' : ''}` : 'Point values and spend targets',
          body: () => `<form data-form="config">
      <div class="card"><div><strong>What a reward is worth to you</strong></div><div class="small muted" style="margin:4px 0 10px">1 = full value. Lower it for points you rarely redeem well.</div><div class="tiles" style="grid-template-columns:repeat(2,minmax(0,1fr))">${haircuts}</div></div>
      <div class="card" style="margin-top:10px"><div><strong>Spend targets to steer toward (max 3)</strong></div><div class="small muted" style="margin-top:4px">Milestones, lounge access and offer conditions. Turned on, suggestions favour the card that gets you there.</div>${gates || '<div class="small muted" style="margin-top:8px">None for your cards.</div>'}</div>
      <button class="btn primary block" style="margin-top:10px" type="submit">Save</button>
    </form>`,
        },
      ],
    },
    {
      group: 'Data',
      items: [
        {
          id: 'data',
          title: 'Export & backup',
          sub: 'CSV, backup file, restore',
          body: () => `<div class="card stack">
      <div class="btns" style="margin-top:0">
        <button class="btn" data-action="export-all">Export all (CSV)</button>
        <button class="btn" data-action="backup">Download backup</button>
      </div>
      <label class="btn block ghost file-btn">Restore from backup…<input type="file" accept="application/json,.json" data-input="restore" hidden></label>
      <div class="small muted">CSV opens in Excel or Google Sheets. The backup is a JSON copy of this device's data and settings. It never includes your /exec URL or token.</div>
    </div>`,
        },
        {
          id: 'about',
          title: 'About',
          sub: `Rulebook ${app.rules.version}`,
          body: () => `<div class="card small muted">Rulebook ${esc(app.rules.version)} · ${app.state.txns.length} transactions on this device · ${app.queue.length} queued${app.state.serverTime ? ` · server ${fmtDateTime(app.state.serverTime)}` : ''}
      <div style="margin-top:10px"><button class="btn sm ghost" data-action="wipe">Clear data on this device</button></div>
    </div>`,
        },
      ],
    },
  ].map((g) => ({ ...g, items: g.items.filter(Boolean) }));
}

function viewSettings() {
  const groups = settingsPages();
  const all = groups.flatMap((g) => g.items);
  const open = all.find((p) => p.id === app.settingsPage) || null;
  // Wide screens show the menu and a page side by side; the first page stands in when none is open.
  const shown = open || all.find((p) => p.id === 'account') || all[0];
  const menu = groups
    .map(
      (g) => `<h2>${esc(g.group)}</h2><div class="card menu">${g.items
        .map(
          (p) => `<button class="menu-row ${shown === p ? 'on' : ''}" data-action="settings-open" data-page="${p.id}">
            <span class="menu-ic ${p.tone ? `tone-${p.tone}` : ''}">${setIcon(p.id)}</span>
            <span class="grow"><span class="menu-title">${esc(p.title)}</span><span class="menu-sub">${esc(p.sub || '')}</span></span>
            <span class="chev" aria-hidden="true">›</span></button>`,
        )
        .join('')}</div>`,
    )
    .join('');
  return `<div class="settings-shell" data-open="${open ? 1 : 0}">
    <section class="settings-menu">${menu}</section>
    <section class="settings-page">
      <div class="page-head"><button class="icon-btn back" data-action="settings-back" aria-label="Back to Settings">‹</button><h1>${esc(shown.title)}</h1></div>
      ${shown.body()}
    </section>
  </div>`;
}

// ------------------------------------------------------------------ events

document.addEventListener('click', async (ev) => {
  const el = ev.target.closest('[data-action]');
  if (!el || el.tagName === 'FORM') return;
  const a = el.dataset.action;
  const w = app.wizard;
  switch (a) {
    case 'card-edit':
      app.cardEdit = el.dataset.id;
      app.cardDraft = null;
      render();
      document.querySelector('[data-form=card]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      break;
    case 'card-cancel':
      app.cardEdit = null;
      render();
      break;
    case 'card-discover-ask':
      app.discoverAsked = true;
      app.discoverRan = false;
      render();
      break;
    case 'card-discover':
      app.discoverAsked = true;
      await runBackfill();
      app.discoverRan = true;
      {
        const n = foundCards().length;
        toast(n ? `Found ${n} card${n === 1 ? '' : 's'}. Check them, then add.` : 'No new cards found in your alert e-mails');
      }
      render();
      break;
    case 'card-found-dismiss': {
      const d = dismissedCards();
      d.add(el.dataset.key);
      localStorage.setItem(DISMISSED, JSON.stringify([...d]));
      render();
      break;
    }
    case 'card-found-setup': {
      const c = foundCards().find((x) => x.key === el.dataset.key);
      if (!c) break;
      const id = c.type && !app.state.profile?.accounts?.[c.type.id] ? c.type.id : undefined;
      app.cardEdit = null;
      app.cardPick = { bank: c.bank, kind: c.kind, id: c.guessed || c.kind === 'debit' ? id : undefined };
      app.cardDraft = { name: c.type && c.guessed ? typeShort(c.type) : '', last4: c.last4, stmtDay: c.stmtDay ?? '' };
      app.cardFrom = { last4: c.last4, label: `${c.bank === 'AXIS' ? 'Axis' : c.bank} ${c.kind} card ••${c.last4}` };
      render();
      setTimeout(() => document.querySelector('[data-form=card]')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
      break;
    }
    case 'card-found-all': {
      let profile = app.state.profile || { accounts: {} };
      const added = [];
      for (const c of foundCards().filter((x) => x.ready)) {
        try {
          profile = E.profileWithCard(profile, app.baseRules, { id: c.type.id, name: typeShort(c.type), last4: c.last4, stmtDay: c.stmtDay, dueOffsetDays: '', limitRupees: '' });
          added.push(c);
        } catch {
          /* left in the list for Check */
        }
      }
      if (added.length) await saveProfile(profile, `${added.length} card${added.length === 1 ? '' : 's'} added. Reading their past alerts…`);
      break;
    }
    case 'card-bank':
      keepCardDraft();
      app.cardPick = { bank: el.dataset.bank };
      {
        const kinds = ['credit', 'debit'].filter((k) => pickableTypes().some((t) => t.bank === el.dataset.bank && t.type === k));
        if (kinds.length === 1) app.cardPick.kind = kinds[0];
      }
      render();
      break;
    case 'card-kind':
      keepCardDraft();
      app.cardPick = { bank: app.cardPick?.bank, kind: el.dataset.kind };
      render();
      break;
    case 'card-remove': {
      const c = app.state.profile?.accounts?.[el.dataset.id];
      if (!c || !confirm(`Remove ${c.name}? Its past transactions stay in your Sheet.`)) break;
      await saveProfile(E.profileWithoutCard(app.state.profile, app.baseRules, el.dataset.id), 'Card removed');
      break;
    }
    case 'tab':
      app.tab = el.dataset.tab;
      if (app.tab === 'settings') app.settingsPage = el.dataset.page || null;
      window.scrollTo(0, 0);
      render();
      break;
    case 'settings-open':
      app.settingsPage = el.dataset.page;
      window.scrollTo(0, 0);
      render();
      break;
    case 'settings-back':
      app.settingsPage = null;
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
      Object.assign(w, { tileId: t.id, merchant: t.merchant, category: t.category, mode: t.mode, forex: !!t.forex, customMerchant: false });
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
    case 'tag-all': {
      const ib = E.inboxItems(app.state, app.rules, opts());
      const rows = el.dataset.scope === 'older' ? ib.untaggedOlder : ib.untaggedCurrent;
      const label = el.dataset.channel === 'upi_supermoney' ? 'super.money' : 'other UPI / POS';
      if (!rows.length || !confirm(`Tag ${rows.length} payment(s) as ${label}?`)) return;
      const now = new Date().toISOString();
      for (const t of rows) {
        t.channel = el.dataset.channel;
        t.updated_at = now;
        enqueue('update', { txn_id: t.txn_id, patch: { channel: el.dataset.channel } });
      }
      await saveState();
      toast(`Tagged ${rows.length} as ${label}. Syncing in the background.`);
      render();
      sync();
      break;
    }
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
    // ---- lock screen
    case 'lock-key':
      await lockKey(el.dataset.key);
      break;
    case 'lock-bio':
      if (await Lock.unlockWithBiometric()) unlock();
      else {
        app.lockMsg = 'Fingerprint not recognised. Use your PIN.';
        render();
      }
      break;
    case 'lock-forgot':
      if (!confirm('Forgot your PIN? The only way back in is to clear CardBrain data on this device (your Google Sheet is not touched). You can then sync everything again. Clear now?')) return;
      await wipeDevice();
      break;
    // ---- privacy & security
    case 'privacy':
      localStorage.setItem(PRIVACY_KEY, isPrivate() ? '0' : '1');
      render();
      break;
    case 'pin-new':
      app.pinSetup = { step: 'new' };
      app.lockMsg = '';
      render();
      break;
    case 'pin-remove':
      app.pinSetup = { step: 'remove' };
      app.lockMsg = '';
      render();
      break;
    case 'pin-cancel':
      app.pinSetup = null;
      app.lockMsg = '';
      render();
      break;
    case 'bio-toggle':
      try {
        if (el.checked) {
          await Lock.enrollBiometric();
          toast('Fingerprint unlock is on');
        } else {
          Lock.disableBiometric();
          toast('Fingerprint unlock is off');
        }
      } catch (e) {
        toast(`Couldn't set up fingerprint: ${e.message}`);
      }
      render();
      break;
    // ---- activity
    case 'filter':
      app.filter[el.dataset.key] = el.dataset.val;
      app.activityLimit = 150;
      render();
      break;
    case 'filter-reset':
      app.filter = { q: '', accountId: '', category: '', status: 'all', range: '90d', sort: 'new' };
      render();
      break;
    case 'more':
      app.activityLimit += 150;
      render();
      break;
    case 'txn-open':
      app.openTxn = app.openTxn === el.dataset.id ? null : el.dataset.id;
      render();
      break;
    case 'export-csv':
      exportCsv(activityRows());
      break;
    case 'export-all':
      exportCsv(L.filterTxns(app.state.txns, app.rules, { range: 'all', sort: 'old' }, new Date()));
      break;
    case 'backup':
      exportBackup();
      break;
    case 'save-note': {
      const input = document.querySelector(`[data-txn-note="${CSS.escape(el.dataset.id)}"]`);
      if (input) await updateTxn(el.dataset.id, { note: input.value.trim() }, input.value.trim() ? 'Note saved' : 'Note removed');
      break;
    }
    case 'always-category':
      await alwaysCategory(el.dataset.id, el.dataset.category);
      break;
    case 'benefit-used': {
      const use = { use_id: uuid(), benefit_id: el.dataset.benefit, account_id: el.dataset.account, ts: new Date().toISOString(), value_paise: 0, note: 'marked as already used' };
      app.state.benefits = [...(Array.isArray(app.state.benefits) ? app.state.benefits : []), use];
      enqueue('benefit', { benefit: use });
      await saveState();
      toast('Marked as used. Showing the next best card.');
      render();
      sync();
      break;
    }
    case 'focus-amount':
      document.querySelector('.amount')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast('Tap the amount on the keypad');
      break;
    case 'scroll-reco':
      document.getElementById('reco')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      break;
    case 'copy-error':
      await copyText(`CardBrain error (rules ${app.rules?.version}, backend ${app.state.backendVersion || '?'})\n${app.lastRenderError || ''}`, 'Error copied');
      break;
    case 'copy-health':
      await copyText(H.reportText(healthNow(), { appVersion: app.rules.version, backendVersion: app.state.backendVersion }), 'Health report copied');
      break;
    case 'copy-unparsed': {
      const u = (app.state.inbox?.unparsed || [])[Number(el.dataset.i)];
      if (u) await copyText(unparsedText(u), 'Copied (digits hidden)');
      break;
    }
    case 'copy-unparsed-all':
      {
        const g = H.groupUnparsed(app.state.inbox?.unparsed || [], { total: app.state.inbox?.unparsedCount });
        await copyText(g.text, `Copied ${g.groups} group(s), digits hidden`);
      }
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
      if (isGoogle() && !G.savedToken()) await googleSignIn();
      else await sync({ full: true, quiet: false });
      break;
    case 'sync-pill':
      if (isDemo() || !isConfigured()) {
        app.tab = 'settings';
        app.settingsPage = 'account';
        render();
      } else if (isGoogle() && !G.savedToken()) await googleSignIn();
      else await sync({ full: true, quiet: false });
      break;
    case 'google-signin':
      await googleSignIn();
      break;
    case 'google-signout':
      await googleSignOut();
      break;
    case 'drive-backup':
      if (!G.savedToken()) await googleSignIn();
      await backupToDrive({ quiet: false });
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
      await wipeDevice();
      break;
  }
});

async function wipeDevice() {
  await G.signOut().catch(() => {});
  await idb.del('local:db');
  await idb.del('state:live');
  await idb.del('state:demo');
  await idb.del('queue');
  Object.values(LS).forEach((k) => localStorage.removeItem(k));
  ['cb.lock', PRIVACY_KEY, 'cb.prompted'].forEach((k) => localStorage.removeItem(k));
  location.reload();
}

document.addEventListener('input', (ev) => {
  const el = ev.target.closest('[data-input]');
  if (!el || !app.wizard) return;
  const k = el.dataset.input;
  if (k === 'q') {
    app.filter.q = el.value;
    app.activityLimit = 150;
    clearTimeout(document._searching);
    document._searching = setTimeout(() => {
      const pos = el.selectionStart;
      render();
      const again = document.querySelector('[data-input="q"]');
      again?.focus();
      again?.setSelectionRange(pos, pos);
    }, 250);
    return;
  }
  if (k === 'note') {
    app.wizard.note = el.value;
    return;
  }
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

document.addEventListener('change', async (ev) => {
  const f = ev.target.closest('[data-filter]');
  if (f) {
    app.filter[f.dataset.filter] = f.value;
    app.activityLimit = 150;
    return render();
  }
  if (ev.target.matches('[data-card-type]')) {
    keepCardDraft();
    app.cardPick = { ...app.cardPick, id: ev.target.value || undefined };
    render();
    return;
  }
  const tc = ev.target.closest('[data-txn-category]');
  if (tc) {
    app.lastCategoryEdit = { txnId: tc.dataset.txnCategory, category: tc.value };
    return updateTxn(tc.dataset.txnCategory, { category: tc.value }, 'Category updated');
  }
  const el = ev.target.closest('[data-input]');
  if (!el || !app.wizard) return;
  if (el.dataset.input === 'restore') {
    if (el.files?.[0]) await restoreBackup(el.files[0]);
    el.value = '';
    return;
  }
  if (el.dataset.input === 'relock') {
    Lock.setRelockAfter(Number(el.value));
    toast('Saved');
    return;
  }
  if (el.dataset.input === 'merchantSel') {
    const w = app.wizard;
    w.tileId = null;
    if (el.value === '__new') {
      w.customMerchant = true;
      w.merchant = '';
      render();
      document.querySelector('[data-input="merchant"]')?.focus();
    } else {
      w.customMerchant = false;
      w.merchant = el.value;
      render();
    }
    return;
  }
  if (el.dataset.input === 'category') {
    const w = app.wizard;
    w.category = el.value;
    w.tileId = null;
    // Keep the merchant only if it belongs to the new category
    if (w.customMerchant || !merchantOptions(w.category).some((m) => m.toLowerCase() === String(w.merchant).toLowerCase())) {
      w.merchant = '';
      w.customMerchant = false;
    }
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
  if (form.dataset.form === 'pin') await submitPin(form);
  if (form.dataset.form === 'card') await submitCard(form);
});

window.addEventListener('online', () => sync());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    app.hiddenAt = Date.now();
    return;
  }
  if (!app.locked && app.hiddenAt && Lock.shouldRelock(Date.now() - app.hiddenAt)) {
    app.locked = true;
    app.pinEntry = '';
  }
  render();
  if (!app.locked) sync();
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
  sync();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

boot().catch((e) => {
  document.getElementById('main').innerHTML = `<div class="card alert">Could not start: ${esc(e.message)}</div>`;
});
