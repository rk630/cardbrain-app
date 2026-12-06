// Ledger tools: search and filters, day grouping, CSV export and JSON backup/restore.
// Pure functions (no DOM, no clock reads): callers pass `now` and the rulebook.

import { istParts, istDate, toMs, periodRange, accountById, normCategory } from './engine.js';

const DAY = 86400000;
const pad = (n) => String(n).padStart(2, '0');
export const istYmd = (ms) => {
  const p = istParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
};
const ymdStart = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return istDate(y, m, d).getTime();
};

export const RANGES = [
  ['month', 'This month'],
  ['30d', '30 days'],
  ['90d', '90 days'],
  ['all', 'All time'],
];

/** [startMs, endMs) for a range filter at `now`. */
export function rangeBounds(range, now, from, to) {
  const n = toMs(now);
  const today = istDate(...Object.values(istParts(n)).slice(0, 3)).getTime();
  switch (range) {
    case 'month': {
      const r = periodRange('cal_month', n);
      return [r.start.getTime(), r.end.getTime()];
    }
    case '30d':
      return [today - 29 * DAY, today + DAY];
    case '90d':
      return [today - 89 * DAY, today + DAY];
    case 'custom':
      return [from ? ymdStart(from) : -Infinity, to ? ymdStart(to) + DAY : Infinity];
    default:
      return [-Infinity, Infinity];
  }
}

/**
 * Parse a search box: words match text fields; "500" matches an amount of Rs 500;
 * ">500", ">=500", "<1000", "<=1000" compare the amount in rupees.
 */
export function parseQuery(q) {
  const words = [];
  const amount = [];
  for (const raw of String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)) {
    const tok = raw.replace(/[₹,]/g, '');
    const m = tok.match(/^(>=|<=|>|<)?(\d+(?:\.\d{1,2})?)$/);
    if (m) amount.push({ op: m[1] || '=', paise: Math.round(parseFloat(m[2]) * 100), raw });
    else words.push(raw);
  }
  return { words, amount };
}

function amountOk(paise, conds) {
  const a = Math.abs(paise);
  return conds.every(({ op, paise: v }) => (op === '>' ? a > v : op === '>=' ? a >= v : op === '<' ? a < v : op === '<=' ? a <= v : a === v));
}

/**
 * Filter and sort transactions.
 * f: { q, accountId, category, status: 'all'|'confirmed'|'pending'|'declined', range, from, to, sort: 'new'|'old'|'high'|'low' }
 */
export function filterTxns(txns, rules, f = {}, now = Date.now()) {
  const { words, amount } = parseQuery(f.q);
  const [lo, hi] = rangeBounds(f.range || 'all', now, f.from, f.to);
  const status = f.status || 'all';
  const out = [];
  for (const t of txns || []) {
    if (!t || t.status === 'deleted') continue;
    if (status !== 'all' && (t.status || 'confirmed') !== status) continue;
    if (f.accountId && t.account_id !== f.accountId) continue;
    if (f.category && normCategory(t.category) !== f.category) continue;
    const ms = toMs(t.txn_ts);
    if (!(ms >= lo && ms < hi)) continue;
    const amt = t.amount_paise === '' || t.amount_paise == null ? null : Number(t.amount_paise);
    if (amount.length) {
      if (amt == null) {
        // A number can still match text, such as a card's last-4 digits
        const hay = `${t.card_last4} ${t.note || ''}`.toLowerCase();
        if (!amount.every((c) => c.op === '=' && hay.includes(c.raw))) continue;
      } else if (!amountOk(amt, amount)) {
        const hay = `${t.card_last4} ${t.merchant || ''} ${t.merchant_raw || ''}`.toLowerCase();
        if (!amount.every((c) => c.op === '=' && hay.includes(c.raw))) continue;
      }
    }
    if (words.length) {
      const acct = accountById(rules, t.account_id);
      const hay = [t.merchant, t.merchant_raw, t.note, t.category, t.channel, t.card_last4, acct?.short, acct?.name, t.status].join(' ').toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
    }
    out.push(t);
  }
  const sort = f.sort || 'new';
  const amtOf = (t) => Math.abs(Number(t.amount_paise) || 0);
  out.sort((a, b) =>
    sort === 'old' ? toMs(a.txn_ts) - toMs(b.txn_ts) : sort === 'high' ? amtOf(b) - amtOf(a) : sort === 'low' ? amtOf(a) - amtOf(b) : toMs(b.txn_ts) - toMs(a.txn_ts),
  );
  return out;
}

/** Totals over rows that count (declined rows are listed but not totalled). */
export function summarize(rows) {
  let spend = 0;
  let refunds = 0;
  let count = 0;
  for (const t of rows) {
    if (!t) continue;
    const a = Number(t.amount_paise);
    if (t.status === 'declined' || !Number.isFinite(a) || t.amount_paise === '' || t.amount_paise == null) continue;
    count += 1;
    if (a >= 0) spend += a;
    else refunds += -a;
  }
  return { count, spendPaise: spend, refundPaise: refunds, netPaise: spend - refunds };
}

/** Group rows (already sorted) into IST days, keeping order. */
export function groupByDay(rows) {
  const groups = [];
  let cur = null;
  for (const t of rows) {
    const day = istYmd(toMs(t.txn_ts));
    if (!cur || cur.day !== day) {
      cur = { day, rows: [] };
      groups.push(cur);
    }
    cur.rows.push(t);
  }
  for (const g of groups) g.totalPaise = summarize(g.rows).netPaise;
  return groups;
}

// ---------------------------------------------------------------- spend snapshot (Now screen)

/**
 * Month-to-date spend vs the same point last month, plus today and the last 7 days (IST).
 * Counts confirmed and pending rows with an INR amount; declined rows are ignored; refunds reduce spend.
 */
export function spendSnapshot(txns, now) {
  const n = toMs(now);
  const p = istParts(n);
  const dayStart = istDate(p.y, p.m, p.d).getTime();
  const monthStart = istDate(p.y, p.m, 1).getTime();
  const prevMonthStart = istDate(p.y, p.m - 1, 1).getTime();
  // Same elapsed point in last month, clamped to its length (e.g. 31 Mar -> 28/29 Feb)
  const prevDays = new Date(Date.UTC(p.y, p.m - 1, 0)).getUTCDate();
  const prevSamePoint = istDate(p.y, p.m - 1, Math.min(p.d, prevDays)).getTime() + (n - dayStart);
  const sums = { month: 0, prevToDate: 0, today: 0, week: 0, count: 0 };
  for (const t of txns || []) {
    if (!t || t.status === 'declined' || t.status === 'deleted' || t.amount_paise === '' || t.amount_paise == null) continue;
    const a = Number(t.amount_paise);
    if (!Number.isFinite(a)) continue;
    const ms = toMs(t.txn_ts);
    if (ms > n) continue;
    if (ms >= monthStart) {
      sums.month += a;
      sums.count += 1;
    }
    if (ms >= prevMonthStart && ms < prevSamePoint) sums.prevToDate += a;
    if (ms >= dayStart) sums.today += a;
    if (ms >= dayStart - 6 * DAY) sums.week += a;
  }
  return {
    monthPaise: sums.month,
    prevToDatePaise: sums.prevToDate,
    deltaPaise: sums.month - sums.prevToDate,
    todayPaise: sums.today,
    weekPaise: sums.week,
    count: sums.count,
    monthLabel: new Date(monthStart + 6 * 3600000).toLocaleString('en-IN', { month: 'long', timeZone: 'Asia/Kolkata' }),
  };
}

/** The most recent `limit` transactions (any status except deleted), newest first. */
export function recentTxns(txns, limit = 5, now = Date.now()) {
  const n = toMs(now);
  return (txns || [])
    .filter((t) => t && t.status !== 'deleted' && toMs(t.txn_ts) <= n)
    .sort((a, b) => toMs(b.txn_ts) - toMs(a.txn_ts))
    .slice(0, limit);
}

// ---------------------------------------------------------------- CSV

const CSV_COLUMNS = ['date', 'time', 'merchant', 'merchant_raw', 'category', 'card', 'last4', 'channel', 'amount_inr', 'currency', 'fx_amount', 'status', 'source', 'note', 'txn_id'];
const TEXT_COLS = new Set(['merchant', 'merchant_raw', 'category', 'card', 'last4', 'channel', 'status', 'source', 'note', 'txn_id', 'currency']);

/** Quote a CSV cell; text that a spreadsheet would run as a formula is prefixed with an apostrophe. */
export function csvCell(v, isText = true) {
  let s = v == null ? '' : String(v);
  if (isText && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows, rules) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const t of rows) {
    const ms = toMs(t.txn_ts);
    const p = istParts(ms);
    const amt = t.amount_paise === '' || t.amount_paise == null ? '' : (Number(t.amount_paise) / 100).toFixed(2);
    const rec = {
      date: istYmd(ms),
      time: `${pad(p.hh)}:${pad(p.mi)}`,
      merchant: t.merchant || '',
      merchant_raw: t.merchant_raw || '',
      category: normCategory(t.category),
      card: accountById(rules, t.account_id)?.short || t.account_id,
      last4: t.card_last4 || '',
      channel: t.channel || '',
      amount_inr: amt,
      currency: t.currency || 'INR',
      fx_amount: t.fx_amount == null || t.fx_amount === '' ? '' : (Number(t.fx_amount) / 100).toFixed(2),
      status: t.status || '',
      source: t.source || '',
      note: t.note || '',
      txn_id: t.txn_id || '',
    };
    lines.push(CSV_COLUMNS.map((c) => csvCell(rec[c], TEXT_COLS.has(c))).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------- backup / restore

export const BACKUP_KIND = 'cardbrain-backup';

/** Never includes the /exec URL or token. */
export function makeBackup({ state, queue, settings }, now = Date.now()) {
  return { kind: BACKUP_KIND, version: 1, exportedAt: new Date(toMs(now)).toISOString(), state, queue: queue || [], settings: settings || {} };
}

/** Validate a backup file's text. Returns the backup or throws with a readable reason. */
export function parseBackup(text) {
  let b;
  try {
    b = JSON.parse(text);
  } catch {
    throw new Error('Not a JSON file');
  }
  if (!b || b.kind !== BACKUP_KIND) throw new Error('Not a CardBrain backup');
  if (b.version !== 1) throw new Error(`Unsupported backup version ${b.version}`);
  if (!b.state || !Array.isArray(b.state.txns)) throw new Error('Backup has no transactions');
  for (const t of b.state.txns) {
    if (!t || typeof t.txn_id !== 'string' || !t.account_id || isNaN(toMs(t.txn_ts))) throw new Error('Backup has a malformed transaction');
  }
  if (b.settings && 'token' in b.settings) delete b.settings.token;
  if (b.settings && 'url' in b.settings) delete b.settings.url;
  return b;
}
