// CardBrain v1 engine: pure ES module (no DOM, no network, no clock reads).
// All money is integer paise (Rs 1 = 100 paise). Every time-dependent function takes an
// explicit `now` (Date | ISO string | epoch ms); only the UI defaults it to new Date().

export const IST_OFFSET_MIN = 330;
const MINUTE = 60000;
const HOUR = 60 * MINUTE;

// ---------------------------------------------------------------- time (IST) helpers

/** Epoch ms of a Date, ISO string or number. Anything else (blank cells, null) is NaN, never an exception. */
export function toMs(x) {
  if (x instanceof Date) return x.getTime();
  if (typeof x === 'number') return x;
  if (typeof x === 'string') return Date.parse(x);
  return NaN;
}

/** Calendar parts of an instant as seen in IST (+05:30). */
export function istParts(x) {
  const d = new Date(toMs(x) + IST_OFFSET_MIN * MINUTE);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), hh: d.getUTCHours(), mi: d.getUTCMinutes() };
}

/** The instant of an IST wall-clock time. Day/month overflow rolls over (Date.UTC semantics). */
export function istDate(y, m, d = 1, hh = 0, mi = 0, ss = 0) {
  return new Date(Date.UTC(y, m - 1, d, hh, mi, ss) - IST_OFFSET_MIN * MINUTE);
}

/** Parse 'YYYY-MM-DD' (IST) and return the instant the day ends (next midnight IST). */
export function endOfIstDay(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return istDate(y, m, d + 1).getTime();
}

export function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addMonths(y, m, n) {
  const t = y * 12 + (m - 1) + n;
  return { y: Math.floor(t / 12), m: (((t % 12) + 12) % 12) + 1 };
}

const pad = (n) => String(n).padStart(2, '0');
const clampDay = (y, m, d) => Math.min(d, daysInMonth(y, m));

/** Month whose (clamped) close day is the first close on/after the given IST date. */
function closeMonthFor(p, day) {
  if (p.d <= clampDay(p.y, p.m, day)) return { y: p.y, m: p.m };
  return addMonths(p.y, p.m, 1);
}

/** Exclusive end of a period that closes on `day` (clamped to month end) of y-m. */
function closeEnd(y, m, day) {
  return istDate(y, m, clampDay(y, m, day) + 1);
}

function shiftedQuarter(p, day, prefix) {
  const c = closeMonthFor(p, day);
  const qm = Math.ceil(c.m / 3) * 3;
  const prev = addMonths(c.y, qm, -3);
  return { key: `${prefix}${c.y}-${pad(qm)}`, start: closeEnd(prev.y, prev.m, day), end: closeEnd(c.y, qm, day) };
}

export const PERIOD_TYPES = ['stmt_cycle', 'stmt_quarter', 'cal_month', 'cal_quarter', 'quarter_ending_25', 'prior_3_months', 'card_year'];

/**
 * The period of `periodType` that contains `date`, as { key, start, end } with end exclusive.
 * All boundaries are IST midnights; statement days beyond a month's length clamp to its last day.
 * An account without a statement day (stmtDay null) behaves as if it closes on the last day of the month.
 */
export function periodRange(periodType, date, account = {}) {
  const p = istParts(date);
  const day = account.stmtDay || 31;
  switch (periodType) {
    case 'cal_month': {
      const n = addMonths(p.y, p.m, 1);
      return { key: `${p.y}-${pad(p.m)}`, start: istDate(p.y, p.m, 1), end: istDate(n.y, n.m, 1) };
    }
    case 'cal_quarter': {
      const q = Math.ceil(p.m / 3);
      const sm = (q - 1) * 3 + 1;
      const n = addMonths(p.y, sm, 3);
      return { key: `${p.y}-Q${q}`, start: istDate(p.y, sm, 1), end: istDate(n.y, n.m, 1) };
    }
    case 'stmt_cycle': {
      const c = closeMonthFor(p, day);
      const prev = addMonths(c.y, c.m, -1);
      return { key: `${c.y}-${pad(c.m)}`, start: closeEnd(prev.y, prev.m, day), end: closeEnd(c.y, c.m, day) };
    }
    case 'stmt_quarter':
      // March-anchored quarters (closing Mar/Jun/Sep/Dec) shifted to the statement day.
      return shiftedQuarter(p, day, 'SQ');
    case 'quarter_ending_25':
      return shiftedQuarter(p, 25, 'Q25-');
    case 'prior_3_months': {
      const s = addMonths(p.y, p.m, -3);
      return { key: `P3-${p.y}-${pad(p.m)}`, start: istDate(s.y, s.m, 1), end: istDate(p.y, p.m, 1) };
    }
    case 'card_year': {
      const [am, ad] = (account.anniversary || '01-01').split('-').map(Number);
      const annivThisYear = istDate(p.y, am, clampDay(p.y, am, ad)).getTime();
      const y0 = toMs(date) >= annivThisYear ? p.y : p.y - 1;
      return { key: `CY${y0}`, start: istDate(y0, am, clampDay(y0, am, ad)), end: istDate(y0 + 1, am, clampDay(y0 + 1, am, ad)) };
    }
    default:
      throw new Error(`Unknown period type: ${periodType}`);
  }
}

export function periodKey(periodType, date, account) {
  return periodRange(periodType, date, account).key;
}

export function previousRange(periodType, date, account) {
  const r = periodRange(periodType, date, account);
  return periodRange(periodType, r.start.getTime() - 1, account);
}

const DAY = 24 * HOUR;
const ymdOf = (ms) => {
  const p = istParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
};

/**
 * Statement and due dates for a credit card at `now` (due date = statement day + dueOffsetDays, IST).
 * While the last statement's due date has not passed, returns it as billed; afterwards the next one.
 * -> null (debit / no offset) | { pending: true } (no statement day yet) |
 *    { billed, statementKey, statementDate, dueDate, daysLeft, nextStatementDate }
 */
export function statementInfo(account, now) {
  if (account.type !== 'credit' || account.dueOffsetDays == null) return null;
  if (!account.stmtDay) return { pending: true, dueOffsetDays: account.dueOffsetDays };
  const nowMs = toMs(now);
  const cur = periodRange('stmt_cycle', nowMs, account);
  const prev = periodRange('stmt_cycle', cur.start.getTime() - 1, account);
  const nextStmt = cur.end.getTime() - DAY;
  let stmt = prev.end.getTime() - DAY;
  let key = prev.key;
  let billed = true;
  if (nowMs >= stmt + (account.dueOffsetDays + 1) * DAY) {
    stmt = nextStmt;
    key = cur.key;
    billed = false;
  }
  const due = stmt + account.dueOffsetDays * DAY;
  const p = istParts(nowMs);
  const today = istDate(p.y, p.m, p.d).getTime();
  return {
    billed,
    statementKey: `${account.id}|${key}`,
    statementDate: ymdOf(stmt),
    dueDate: ymdOf(due),
    daysLeft: Math.round((due - today) / DAY),
    nextStatementDate: ymdOf(nextStmt),
  };
}

/**
 * What is owed on a credit card right now.
 * - Exact: the latest statement e-mail (last 50 days) gives the total due and due date.
 * - Estimate: otherwise, the spend in the last closed statement cycle from your alerts (no spend = no bill).
 * Payments seen in payment e-mails since the statement are subtracted; when they cover the bill it is paid.
 * -> null (debit / unknown schedule with no statement) |
 *    { status: 'due'|'paid'|'none', exact, duePaise, minDuePaise, paidPaise, outstandingPaise, dueDate, statementDate, statementKey, daysLeft }
 */
export function billStatus(state, rules, account, now) {
  if (account.type !== 'credit') return null;
  const nowMs = toMs(now);
  const bills = (Array.isArray(state?.bills) ? state.bills : []).filter((b) => b && b.account_id === account.id);
  const stmt = bills
    .filter((b) => b.kind === 'statement' && Number.isFinite(Number(b.amount_paise)) && b.amount_paise !== '' && nowMs - toMs(b.received_at) <= 50 * DAY && toMs(b.received_at) <= nowMs)
    .sort((a, b) => toMs(b.received_at) - toMs(a.received_at))[0];
  const info = statementInfo(account, now);
  let due;
  let minDue = null;
  let dueDate;
  let statementDate;
  let statementKey;
  let exact;
  if (stmt) {
    exact = true;
    due = Number(stmt.amount_paise);
    minDue = stmt.min_due_paise === '' || stmt.min_due_paise == null ? null : Number(stmt.min_due_paise);
    statementDate = ymdOf(toMs(stmt.received_at));
    dueDate = stmt.due_date || (info && !info.pending ? info.dueDate : ymdOf(toMs(stmt.received_at) + (account.dueOffsetDays ?? 20) * DAY));
    statementKey = `${account.id}|stmt-${statementDate}`;
  } else {
    if (!info || info.pending || !info.billed) return info && !info.pending ? { status: 'none', exact: false, ...info } : null;
    exact = false;
    const prev = previousRange('stmt_cycle', nowMs, account);
    due = 0;
    for (const t of (state?.txns || [])) {
      if (!t || t.account_id !== account.id || t.status === 'declined' || t.status === 'deleted') continue;
      const v = Number(t.amount_paise);
      if (Number.isFinite(v) && t.amount_paise !== '' && inRange(t, prev) && normCategory(t.category) !== 'card_bill') due += v;
    }
    due = Math.max(0, due);
    dueDate = info.dueDate;
    statementDate = info.statementDate;
    statementKey = info.statementKey;
  }
  const since = toMs(`${statementDate}T00:00:00+05:30`);
  const paid = bills
    .filter((b) => b.kind === 'payment' && toMs(b.received_at) >= since && toMs(b.received_at) <= nowMs)
    .reduce((s, b) => s + (Number(b.amount_paise) || 0), 0);
  const outstanding = Math.max(0, due - paid);
  const p = istParts(nowMs);
  const today = istDate(p.y, p.m, p.d).getTime();
  const daysLeft = dueDate ? Math.round((toMs(`${dueDate}T00:00:00+05:30`) - today) / DAY) : null;
  const status = due <= 0 ? 'none' : outstanding <= 100 ? 'paid' : 'due';
  return { status, exact, duePaise: due, minDuePaise: minDue, paidPaise: paid, outstandingPaise: outstanding, dueDate, statementDate, statementKey, daysLeft };
}

/** Window a gate's progress accumulates in. A prior_3_months gate is fed by this month and the two before it. */
function gateProgressRange(gate, now, account) {
  if (gate.period === 'prior_3_months') {
    const p = istParts(now);
    const s = addMonths(p.y, p.m, -2);
    const n = addMonths(p.y, p.m, 1);
    return { key: `R3-${p.y}-${pad(p.m)}`, start: istDate(s.y, s.m, 1), end: istDate(n.y, n.m, 1) };
  }
  return periodRange(gate.period, now, account);
}

// ---------------------------------------------------------------- money helpers

const bp = (rate) => Math.round(rate * 10000);
/** floor(A × rate) in integer arithmetic (rates are held as basis points). */
export const pct = (amountPaise, rate) => Math.trunc((amountPaise * bp(rate)) / 10000);

export function formatINR(paise, { decimals = 0, sign = false } = {}) {
  const neg = paise < 0;
  const abs = Math.abs(paise) / 100;
  const fixed = abs.toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const last3 = int.slice(-3);
  const rest = int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  const grouped = rest ? `${rest},${last3}` : last3;
  return `${neg ? '−' : sign ? '+' : ''}₹${grouped}${frac ? '.' + frac : ''}`;
}

export function formatPct(fraction, digits = 2) {
  return `${(fraction * 100).toFixed(digits).replace(/\.?0+$/, '')}%`;
}

// ---------------------------------------------------------------- rules access

const ruleIndex = new WeakMap();
function idx(rules) {
  let i = ruleIndex.get(rules);
  if (!i) {
    i = { byId: new Map(rules.accounts.map((a) => [a.id, a])), gates: new Map((rules.gates || []).map((g) => [g.id, g])) };
    ruleIndex.set(rules, i);
  }
  return i;
}
export const accountById = (rules, id) => idx(rules).byId.get(id);
export const gateById = (rules, id) => idx(rules).gates.get(id);

export function effectiveConfig(rules, state, opts = {}) {
  const c = { ...(state?.config || {}), ...(opts.config || {}) };
  const activeGates = c.activeGates ?? c.active_gates ?? [];
  return {
    haircuts: { ...rules.haircuts, ...(c.haircuts || {}) },
    activeGates: (Array.isArray(activeGates) ? activeGates : []).slice(0, 3),
    gateValues: { ...(c.gateValues ?? c.gate_values ?? {}) },
    pBind: opts.pBind ?? c.pBind ?? null,
  };
}

// ---------------------------------------------------------------- ledger helpers

export function liveTxns(state) {
  return (state?.txns || []).filter(
    (t) => t && t.status !== 'declined' && t.status !== 'deleted' && t.amount_paise !== '' && t.amount_paise != null && Number.isFinite(Number(t.amount_paise)),
  );
}

/** Common category spellings mapped to rulebook names (kept identical to CATEGORY_ALIASES in Code.gs). */
export const CATEGORY_ALIASES = {
  grocery: 'groceries', supermarket: 'groceries', quick_commerce: 'groceries',
  online_shopping: 'shopping', ecommerce: 'shopping', e_commerce: 'shopping', online: 'shopping', retail: 'shopping',
  food: 'food_delivery', fooddelivery: 'food_delivery', food_order: 'food_delivery',
  restaurant: 'dining', restaurants: 'dining', eating_out: 'dining',
  movie: 'movies', cinema: 'movies',
  utility: 'utilities', bills: 'utilities', bill: 'utilities', electricity: 'utilities',
  mobile: 'telecom', recharge: 'telecom', phone: 'telecom', internet: 'telecom',
  taxi: 'cab', cabs: 'cab', ride: 'cab', rides: 'cab',
  jewelry: 'jewellery', petrol: 'fuel', gas: 'fuel',
  train: 'railways', rail: 'railways', irctc: 'railways', toll: 'transit_tolls', tolls: 'transit_tolls', metro: 'transit_tolls',
  clothing: 'apparel', fashion: 'apparel', medical: 'health', pharmacy: 'health', gym: 'fitness',
  ott: 'entertainment', subscription: 'entertainment', government: 'govt', tax: 'govt',
  giftcard: 'gift_card', gift_cards: 'gift_card', credit_card_bill: 'card_bill', cc_bill: 'card_bill',
};

/** "Food Delivery" / "food-delivery" / "Grocery" -> "food_delivery" / "groceries". */
export function normCategory(c) {
  const s = String(c ?? '').trim().toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) return 'other';
  return CATEGORY_ALIASES[s] || s;
}

export function txnSpend(t) {
  return {
    amountPaise: Number(t.amount_paise),
    merchant: t.merchant || '',
    category: normCategory(t.category),
    channel: t.channel || 'pos',
    forex: !!t.currency && t.currency !== 'INR',
    day: istDay(t.txn_ts),
  };
}

/** Day of the week in IST: 0 = Sunday ... 6 = Saturday. */
export function istDay(ts) {
  const ms = toMs(ts);
  return Number.isFinite(ms) ? new Date(ms + 5.5 * HOUR).getUTCDay() : null;
}

const inRange = (t, r) => {
  const ms = toMs(t.txn_ts);
  return ms >= r.start.getTime() && ms < r.end.getTime();
};

export function normalizeSpend(s) {
  return {
    amountPaise: Math.round(Number(s.amountPaise) || 0),
    merchant: s.merchant || '',
    category: normCategory(s.category),
    mode: s.mode || 'online',
    channel: s.channel,
    forex: !!s.forex,
    upiOk: s.upiOk !== false,
    day: s.day ?? null,
  };
}

// ---------------------------------------------------------------- buckets

function bucketMatches(rules, account, b, s) {
  if (s.forex ? !b.forex : b.forex) return false;
  // Day-limited rates (e.g. weekend dining): only on those IST weekdays.
  if (b.days && !b.days.includes(s.day)) return false;
  if (b.merchants && !b.merchants.includes(s.merchant)) return false;
  if (b.categories && !b.categories.includes(s.category)) return false;
  if (b.channels && !b.channels.includes(s.channel)) return false;
  if (b.excludeChannels?.includes(s.channel)) return false;
  if (account.excludeChannels?.includes(s.channel)) return false;
  if (b.excludeSet && (rules.excludeSets[b.excludeSet] || []).includes(s.category)) return false;
  if (b.excludeCategories?.includes(s.category)) return false;
  return true;
}

export function bucketFor(rules, account, spend) {
  for (const b of account.buckets || []) if (!b.tier && bucketMatches(rules, account, b, spend)) return b;
  return null;
}

/**
 * Spend tiers (e.g. "35 points per ₹200 on spends above ₹1.5 lakh a month"): a bucket with
 * tier: { period, abovePaise } is a top-up over the normal bucket, on the part of this spend that lies above
 * the threshold, counting the card's earlier spends in that period (excluding the tier's excluded categories).
 */
function tierTopUp(ctx, account, spend, base) {
  const A = spend.amountPaise;
  let best = null;
  for (const t of account.buckets || []) {
    if (!t.tier || !bucketMatches(ctx.rules, account, t, spend)) continue;
    const range = periodRange(t.tier.period || 'cal_month', ctx.now, account);
    let spent = 0;
    for (const x of ctx.txnsFor(account.id)) {
      if (!inRange(x, range)) continue;
      const s = txnSpend(x);
      if ((t.excludeCategories || []).includes(s.category)) continue;
      spent += s.amountPaise;
    }
    const above = Math.max(0, spent + A - t.tier.abovePaise) - Math.max(0, spent - t.tier.abovePaise);
    const extra = above > 0 ? rawEarn(t, above) - (base ? rawEarn(base, above) : 0) : 0;
    const v = { bucket: t, above, extra, leftToTier: Math.max(0, t.tier.abovePaise - spent) };
    if (!best || v.extra > best.extra) best = v;
  }
  return best;
}

export function effRate(b) {
  return b.stepPaise ? (b.pointsPerStep * b.pointValuePaise) / b.stepPaise : b.rate;
}

/** Reward value in paise before haircut (minimum-ticket and spend-block truncation applied). */
export function rawEarn(b, amountPaise) {
  if (amountPaise < 0) return -rawEarn(b, -amountPaise);
  if (b.minTxnPaise && amountPaise < b.minTxnPaise) return 0;
  const v = b.stepPaise ? Math.floor(amountPaise / b.stepPaise) * b.pointsPerStep * b.pointValuePaise : pct(amountPaise, b.rate);
  return b.perTxnCapPaise ? Math.min(v, b.perTxnCapPaise) : v;
}

// ---------------------------------------------------------------- context

function normalizeSales(rules, sales) {
  const out = {};
  for (const [bank, v] of Object.entries(sales || {})) {
    if (!v) continue;
    out[bank] = { capPaise: typeof v === 'object' && v.capPaise ? v.capPaise : rules.instantSale?.defaultCapPaise ?? 150000 };
  }
  return out;
}

function makeCtx(state, rules, opts) {
  const now = toMs(opts.now ?? Date.now());
  const all = liveTxns(state);
  const byAcct = new Map();
  for (const t of all) {
    if (!byAcct.has(t.account_id)) byAcct.set(t.account_id, []);
    byAcct.get(t.account_id).push(t);
  }
  const ctx = {
    rules,
    state: state || {},
    now,
    cfg: effectiveConfig(rules, state, opts),
    opts,
    sales: normalizeSales(rules, opts.sales),
    capCache: new Map(),
    txnsFor: (id) => byAcct.get(id) || [],
  };
  ctx.sm = axisSmFromCtx(ctx);
  return ctx;
}

function capUsed(ctx, account, bucket) {
  const group = bucket.capGroup || bucket.id;
  const key = `${account.id}|${group}`;
  if (ctx.capCache.has(key)) return ctx.capCache.get(key);
  const range = periodRange(bucket.period || 'stmt_cycle', ctx.now, account);
  let used = 0;
  // Counts confirmed, pending and boundary rows: anything not declined.
  for (const t of ctx.txnsFor(account.id)) {
    if (!inRange(t, range)) continue;
    const s = txnSpend(t);
    const b = bucketFor(ctx.rules, account, s);
    if (!b || (b.capGroup || b.id) !== group) continue;
    used += rawEarn(b, s.amountPaise);
  }
  used = Math.max(0, used);
  ctx.capCache.set(key, used);
  return used;
}

export function capStatus(state, rules, accountId, bucketId, opts = {}) {
  const ctx = makeCtx(state, rules, opts);
  const account = accountById(rules, accountId);
  const b = account.buckets.find((x) => x.id === bucketId);
  const used = capUsed(ctx, account, b);
  return { usedPaise: used, capPaise: b.capPaise, leftPaise: Math.max(0, b.capPaise - used), key: periodKey(b.period || 'stmt_cycle', ctx.now, account) };
}

// ---------------------------------------------------------------- personal profile (kept out of public files)

/** Per-account fields that identify the owner's cards. The public build replaces them with placeholders. */
export const PROFILE_FIELDS = ['name', 'short', 'network', 'last4', 'aliases', 'upiLast4', 'expiry', 'anniversary', 'stmtDay', 'dueOffsetDays', 'firstStatementPending', 'dailyLimits'];

/** Extract the personal profile from a full rulebook (catalog-only card types are not the owner's cards). */
export function profileFromRules(rules) {
  const own = rules.accounts.filter((a) => !a.catalog);
  const ownIds = new Set(own.map((a) => a.id));
  const accounts = {};
  for (const a of own) {
    const p = {};
    for (const f of PROFILE_FIELDS) if (a[f] !== undefined) p[f] = a[f];
    accounts[a.id] = p;
  }
  const usedPools = new Set(own.map((a) => a.limitPool).filter(Boolean));
  const pools = Object.entries(rules.limitPools || {}).filter(([id]) => usedPools.has(id));
  const limitPools = Object.fromEntries(pools.map(([id, pool]) => [id, pool.limitPaise]));
  const poolLabels = Object.fromEntries(pools.map(([id, pool]) => [id, pool.label]));
  const gateLabels = Object.fromEntries((rules.gates || []).filter((g) => ownIds.has(g.accountId)).map((g) => [g.id, g.label]));
  return { totalCreditLimitPaise: rules.totalCreditLimitPaise, limitPools, poolLabels, gateLabels, accounts };
}

/** Keep only the given accounts, with the gates, benefits and limit pools that belong to them. */
function keepAccounts(rules, accounts) {
  const ids = new Set(accounts.map((a) => a.id));
  const pools = new Set(accounts.map((a) => a.limitPool).filter(Boolean));
  return {
    ...rules,
    accounts,
    gates: (rules.gates || []).filter((g) => !g.accountId || ids.has(g.accountId)),
    benefits: (rules.benefits || []).filter((b) => !b.accountId || ids.has(b.accountId)),
    limitPools: Object.fromEntries(Object.entries(rules.limitPools || {}).filter(([id]) => pools.has(id))),
  };
}

/**
 * Overlay a personal profile (from the private backend) on a rulebook. Returns a new rulebook.
 * The rulebook is a catalog of card types; only the cards in the profile are kept, so every user
 * (the owner, or a friend with her own backend) sees and is scored on just their own cards.
 * With no profile (demo / not connected), catalog-only card types are hidden.
 */
export function applyProfile(rules, profile) {
  if (!profile || !profile.accounts) return keepAccounts(rules, rules.accounts.filter((a) => !a.catalog));
  const baseName = Object.fromEntries(rules.accounts.map((a) => [a.id, a.name]));
  const accounts = rules.accounts
    .filter((a) => profile.accounts[a.id])
    .map((a) => {
      const p = profile.accounts[a.id];
      const merged = { ...a };
      for (const f of PROFILE_FIELDS) {
        if (f in p) merged[f] = p[f];
        else if (!(a.catalog && f === 'network')) delete merged[f]; // a catalog type's network is public product info
      }
      if (!merged.name) merged.name = a.name;
      if (!merged.short) merged.short = merged.name;
      if (!Array.isArray(merged.last4)) merged.last4 = [];
      if (!Array.isArray(merged.aliases)) merged.aliases = [];
      return merged;
    });
  const kept = keepAccounts(rules, accounts);
  const limitPools = {};
  for (const [id, pool] of Object.entries(kept.limitPools)) {
    const p = { ...pool };
    // A limit the user has not entered is unknown (null), never the public placeholder.
    if (profile.limitPools) p.limitPaise = id in profile.limitPools ? profile.limitPools[id] : null;
    if (profile.poolLabels?.[id]) p.label = profile.poolLabels[id];
    limitPools[id] = p;
  }
  const nameOf = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  const gates = kept.gates.map((g) => {
    if (profile.gateLabels?.[g.id]) return { ...g, label: profile.gateLabels[g.id] };
    const from = baseName[g.accountId];
    const to = nameOf[g.accountId];
    return from && to && from !== to && g.label ? { ...g, label: g.label.split(from).join(to) } : g;
  });
  const total = profile.totalCreditLimitPaise ?? Object.values(limitPools).reduce((s, p) => s + (Number(p.limitPaise) || 0), 0);
  return { ...kept, limitPools, gates, totalCreditLimitPaise: total };
}

/**
 * Settings > My cards (users whose cards live in their own Sheet). Adds or replaces one card in a profile.
 * card: { id (card type from the rulebook), name, last4 ("1234" or "1234, 5678"), stmtDay, dueOffsetDays,
 *         limitRupees, expiry ("MM/YY", optional) }. Throws an Error with a plain-language message.
 */
export function profileWithCard(profile, catalog, card) {
  const type = (catalog.accounts || []).find((a) => a.id === card.id);
  if (!type) throw new Error('Pick a card type');
  const last4 = String(card.last4 || '').split(/[\s,]+/).filter(Boolean);
  if (!last4.length || last4.some((l) => !/^\d{4}$/.test(l))) throw new Error('Last 4 digits: four numbers (separate add-on cards with commas)');
  const name = String(card.name || '').trim().slice(0, 40);
  if (!name) throw new Error('Give the card a name');
  const out = { bank: type.bank, name, short: name.slice(0, 24), last4, aliases: [] };
  const expiry = String(card.expiry || '').trim();
  if (expiry) {
    if (!/^(0[1-9]|1[0-2])\/\d{2}$/.test(expiry)) throw new Error('Expiry: MM/YY, e.g. 08/29');
    out.expiry = expiry;
    out.anniversary = `${expiry.slice(0, 2)}-01`;
  }
  if (type.type === 'credit') {
    const d = Number(card.stmtDay);
    if (!(Number.isInteger(d) && d >= 1 && d <= 31)) throw new Error('Statement day: the day of the month your statement is made (1-31)');
    out.stmtDay = d;
    const o = card.dueOffsetDays === '' || card.dueOffsetDays == null ? (type.dueOffsetDays ?? 20) : Number(card.dueOffsetDays);
    if (!(Number.isInteger(o) && o >= 0 && o <= 60)) throw new Error('Days to pay: 0-60 days after the statement');
    out.dueOffsetDays = o;
    const lim = Number(String(card.limitRupees ?? '').replace(/[,\s₹]/g, ''));
    if (card.limitRupees !== '' && card.limitRupees != null) {
      if (!(lim >= 0 && lim <= 1e9)) throw new Error('Credit limit: an amount in rupees');
      out.limitPaise = Math.round(lim * 100);
    }
  }
  const accounts = { ...(profile?.accounts || {}), [type.id]: out };
  for (const [id, a] of Object.entries(accounts)) {
    if (id === type.id) continue;
    const clash = a.bank === out.bank && [...(a.last4 || []), ...(a.aliases || [])].find((l) => last4.includes(l));
    if (clash) throw new Error(`••${clash} is already on ${a.name}`);
  }
  return withPools({ ...(profile || {}), accounts }, catalog);
}

/** Remove one card from a profile. */
export function profileWithoutCard(profile, catalog, id) {
  const accounts = { ...(profile?.accounts || {}) };
  delete accounts[id];
  return withPools({ ...(profile || {}), accounts }, catalog);
}

/** Limit pools (cards of one bank that share a limit) follow the limits entered on the cards. */
function withPools(profile, catalog) {
  const limitPools = {};
  for (const [id, a] of Object.entries(profile.accounts)) {
    const pool = (catalog.accounts || []).find((x) => x.id === id)?.limitPool;
    if (pool && a.limitPaise != null) limitPools[pool] = a.limitPaise;
  }
  const { totalCreditLimitPaise, gateLabels, poolLabels, ...rest } = profile;
  return { ...rest, limitPools };
}

// ---------------------------------------------------------------- Axis super.money unlock math

export function smCap(O, u) {
  return Math.max(u.floorPaise, pct(O, u.rate1));
}

export function smMetrics(M, O, u) {
  const capO = smCap(O, u);
  const m3 = pct(M, u.rate3);
  return {
    M,
    O,
    capO,
    m3,
    S: Math.max(0, m3 - capO),
    H: Math.max(0, capO - m3),
    paid: Math.min(m3, capO),
    floorSpendPaise: Math.round(u.floorPaise / u.rate1),
  };
}

/** The super.money-style card (3% in its app, credited only up to 1% of other spends): any account with `unlock`. */
export function smAccountOf(rules) {
  return (rules?.accounts || []).find((a) => a.unlock) || null;
}

function axisSmFromCtx(ctx) {
  const account = smAccountOf(ctx.rules);
  if (!account) return null;
  const u = account.unlock;
  const range = periodRange('stmt_cycle', ctx.now, account);
  const excl = ctx.rules.excludeSets.axis_sm || [];
  let M = 0;
  let O = 0;
  let unknownCount = 0;
  let unknownPaise = 0;
  for (const t of ctx.txnsFor(account.id)) {
    if (!inRange(t, range)) continue;
    const A = Number(t.amount_paise);
    if (Math.abs(A) < u.minTxnPaise) continue; // under Rs 100 earns 0 and adds 0 to O
    if (excl.includes(normCategory(t.category))) continue;
    if (t.channel === 'upi_supermoney' || t.channel === 'upi_unknown') {
      M += A;
      if (t.channel === 'upi_unknown') {
        unknownCount += 1;
        unknownPaise += A;
      }
    } else if (['upi_other', 'pos', 'online'].includes(t.channel)) {
      O += A;
    }
  }
  return { ...smMetrics(Math.max(0, M), Math.max(0, O), u), unknownCount, unknownPaise, key: range.key, start: range.start, end: range.end };
}

export function axisSmState(state, rules, opts = {}) {
  return makeCtx(state, rules, opts).sm;
}

function scoreAxisSm(ctx, account, spend, r) {
  const u = account.unlock;
  const sm = ctx.sm;
  const A = spend.amountPaise;
  r.currency = 'real';
  if (spend.forex) {
    r.bucketLabel = 'No cashback on forex';
    return;
  }
  if ((ctx.rules.excludeSets.axis_sm || []).includes(spend.category)) {
    r.bucketLabel = `${spend.category} excluded`;
    return;
  }
  if (A < u.minTxnPaise) {
    r.bucketLabel = 'Under ₹100 earns ₹0';
    return;
  }
  if (spend.channel === 'upi_supermoney' || spend.channel === 'upi_unknown') {
    const before = Math.min(sm.m3, sm.capO);
    const after = Math.min(pct(sm.M + A, u.rate3), sm.capO);
    r.vEarn = after - before;
    r.bucketId = 'sm_3pct';
    r.bucketLabel = 'super.money UPI 3%';
    r.capPaise = sm.capO;
    r.capLeftBefore = sm.H;
    r.capLeftAfter = sm.H - r.vEarn;
    if (r.vEarn < pct(A, u.rate3)) r.notes.push(`3% only on ${formatINR(sm.H)} headroom`);
  } else {
    r.vEarn = pct(A, u.rate1);
    r.bucketId = 'sm_1pct';
    r.bucketLabel = 'Other UPI / card 1%';
    r.vUnlock = Math.max(0, Math.min(sm.S, smCap(sm.O + A, u) - sm.capO));
  }
}

// ---------------------------------------------------------------- availability, fees, gates, benefits

function expiryEnd(account) {
  const m = /^(\d{1,2})\/(\d{2})$/.exec(String(account.expiry || ''));
  if (!m) return Infinity; // expiry not entered: never treat the card as expired
  return istDate(2000 + Number(m[2]), Number(m[1]) + 1, 1).getTime();
}

function availFromCtx(ctx, account) {
  if (!account.limitPool) return null;
  const poolIds = ctx.rules.accounts.filter((a) => a.limitPool === account.limitPool).map((a) => a.id);
  let latest = null;
  for (const id of poolIds) {
    for (const t of ctx.txnsFor(id)) {
      const v = Number(t.avail_limit_paise);
      if (t.avail_limit_paise === '' || t.avail_limit_paise == null || !Number.isFinite(v)) continue;
      if (!latest || toMs(t.txn_ts) > toMs(latest.txn_ts)) latest = t;
    }
  }
  if (!latest) return estimateAvail(ctx, account, poolIds);
  let avail = Number(latest.avail_limit_paise);
  const asOf = toMs(latest.txn_ts);
  for (const id of poolIds) {
    for (const t of ctx.txnsFor(id)) {
      if (t.status === 'pending' && toMs(t.txn_ts) > asOf) avail -= Number(t.amount_paise);
    }
  }
  return { availPaise: avail, asOf: new Date(asOf).toISOString(), estimated: false };
}

/**
 * For banks whose alerts never carry the available limit (SBI, HDFC): limit minus spend since the last
 * statement, plus the last statement's spend while its due date has not passed (assumed unpaid until then).
 * Clearly an estimate: used for warnings, never to hide a card.
 */
function estimateAvail(ctx, account, poolIds) {
  const pool = ctx.rules.limitPools?.[account.limitPool];
  if (!pool?.limitPaise) return null;
  let used = 0;
  for (const id of poolIds) {
    const a = accountById(ctx.rules, id);
    const cur = periodRange('stmt_cycle', ctx.now, a);
    const info = statementInfo(a, ctx.now);
    const from = info && !info.pending && info.billed ? previousRange('stmt_cycle', ctx.now, a).start.getTime() : cur.start.getTime();
    for (const t of ctx.txnsFor(id)) {
      const ms = toMs(t.txn_ts);
      const v = Number(t.amount_paise);
      if (ms >= from && ms <= ctx.now && Number.isFinite(v) && normCategory(t.category) !== 'card_bill') used += v;
    }
  }
  return { availPaise: pool.limitPaise - Math.max(0, used), asOf: new Date(ctx.now).toISOString(), estimated: true };
}

function monthCategorySpend(ctx, account, category, period = 'cal_month') {
  const r = periodRange(period, ctx.now, account);
  let sum = 0;
  for (const t of ctx.txnsFor(account.id)) if (normCategory(t.category) === category && inRange(t, r)) sum += Number(t.amount_paise);
  return sum;
}

function feesFor(ctx, account, spend) {
  const A = spend.amountPaise;
  let cost = 0;
  const notes = [];
  if (spend.forex) {
    const markup = account.forexMarkup ?? 0.0413;
    cost += Math.round((A * bp(markup)) / 10000);
    notes.push(`${formatPct(markup)} forex markup`);
  }
  for (const f of account.fees || []) {
    if (f.categories && !f.categories.includes(spend.category)) continue;
    if (f.minSinglePaise != null && A <= f.minSinglePaise) continue;
    if (f.flatPaise) {
      // A fixed fee per transaction (e.g. ₹199 + GST on rent).
      cost += f.flatPaise;
      notes.push(f.label);
      if (!f.rate) continue;
    }
    if (f.wholeOverPaise != null) {
      // Charged on the WHOLE period total once it crosses the threshold (e.g. SBI: 1% on all utility spend
      // once the cycle's utility total passes ₹50,000): crossing it now costs the whole total, after that each spend.
      const before = monthCategorySpend(ctx, account, spend.category, f.period || 'stmt_cycle');
      const after = before + A;
      const base = after <= f.wholeOverPaise ? 0 : before > f.wholeOverPaise ? A : after;
      if (base > 0) {
        cost += Math.round((base * bp(f.rate)) / 10000);
        notes.push(f.label);
      }
      continue;
    }
    if (f.monthlyOverPaise != null) {
      const m = monthCategorySpend(ctx, account, spend.category);
      const over = Math.max(0, m + A - f.monthlyOverPaise) - Math.max(0, m - f.monthlyOverPaise);
      if (over > 0) {
        cost += Math.round((over * bp(f.rate)) / 10000);
        notes.push(f.label);
      }
      continue;
    }
    cost += Math.round((A * bp(f.rate)) / 10000);
    notes.push(f.label);
  }
  return { cost, notes };
}

function gateCounts(rules, gate, spend) {
  if (gate.excludeChannels?.includes(spend.channel)) return false;
  if (gate.excludeCategories?.includes(spend.category)) return false;
  if (gate.excludeSet && (rules.excludeSets[gate.excludeSet] || []).includes(spend.category)) return false;
  return true;
}

function sumGateSpend(ctx, gate, range) {
  let P = 0;
  let N = 0;
  for (const t of ctx.txnsFor(gate.accountId)) {
    if (!inRange(t, range)) continue;
    const s = txnSpend(t);
    if (!gateCounts(ctx.rules, gate, s)) continue;
    if (t.status === 'pending') N += s.amountPaise;
    else P += s.amountPaise;
  }
  return { P, N };
}

function gateProgressCtx(ctx, gate) {
  const account = accountById(ctx.rules, gate.accountId);
  const range = gateProgressRange(gate, ctx.now, account);
  const { P, N } = sumGateSpend(ctx, gate, range);
  return { P, N, T: gate.targetPaise, range };
}

/**
 * Uses of a monthly benefit this calendar month: the larger of the uses you recorded (tapping "I paid with
 * this" or "already used") and the payments seen on that card at that platform. Taking the larger avoids
 * double counting a payment that was also recorded, and still catches bookings made outside the app.
 */
export function benefitUsesThisMonth(state, rules, benefitId, now) {
  const r = periodRange('cal_month', now);
  const recorded = (Array.isArray(state?.benefits) ? state.benefits : []).filter((u) => u && u.benefit_id === benefitId && inRange({ txn_ts: u.ts }, r)).length;
  const b = (rules.benefits || []).find((x) => x.id === benefitId);
  if (!b) return recorded;
  const names = (b.platform ? [b.platform] : b.merchants || []).map((m) => String(m).toLowerCase());
  if (!names.length) return recorded;
  const minPaise = b.minTxnPaise || 1;
  const seen = (Array.isArray(state?.txns) ? state.txns : []).filter((t) => {
    if (!t || t.account_id !== b.accountId || t.status === 'declined' || t.status === 'deleted') return false;
    if (!(Number(t.amount_paise) >= minPaise) || !inRange(t, r)) return false;
    const m = String(t.merchant || '').toLowerCase();
    const raw = String(t.merchant_raw || '').toLowerCase();
    return names.some((n) => m === n || raw.includes(n.replace(/\s+/g, '')) || raw.includes(n));
  }).length;
  return Math.max(recorded, seen);
}

function benefitUses(ctx, benefitId) {
  return benefitUsesThisMonth(ctx.state, ctx.rules, benefitId, ctx.now);
}

// ---------------------------------------------------------------- scoring

function estimatePBind(used, earnedNow, cap) {
  if (!cap) return 0;
  return Math.min(1, (used + earnedNow) / cap);
}

function displayLast4(account, channel) {
  if (channel?.startsWith('upi') && account.upiLast4) return account.upiLast4;
  return account.last4[0];
}

function scoreRoute(ctx, account, spend) {
  const A = spend.amountPaise;
  const r = {
    accountId: account.id,
    bank: account.bank,
    name: account.short,
    last4: displayLast4(account, spend.channel),
    channel: spend.channel,
    vEarn: 0,
    vUnlock: 0,
    vGate: 0,
    vBenefit: 0,
    cCap: 0,
    cFees: 0,
    cRisk: 0,
    score: 0,
    bucketId: null,
    bucketLabel: '',
    currency: 'real',
    capPaise: null,
    capLeftBefore: null,
    capLeftAfter: null,
    scarce: false,
    split: null,
    eligible: true,
    notes: [],
    warnings: [],
  };

  if (ctx.now >= expiryEnd(account)) {
    r.eligible = false;
    r.warnings.push(`Card expired ${account.expiry}`);
  }

  if (account.unlock) {
    scoreAxisSm(ctx, account, spend, r);
  } else {
    const b = bucketFor(ctx.rules, account, spend);
    if (b) {
      r.bucketId = b.id;
      r.bucketLabel = b.label;
      r.currency = b.currency;
      const raw = rawEarn(b, A);
      let earned = raw;
      if (b.capPaise) {
        const used = capUsed(ctx, account, b);
        const capLeft = Math.max(0, b.capPaise - used);
        earned = Math.min(raw, capLeft);
        r.capPaise = b.capPaise;
        r.capLeftBefore = capLeft;
        r.capLeftAfter = capLeft - earned;
        const rate = effRate(b);
        const aUsed = Math.min(A, capLeft / rate);
        if (b.scarcity) {
          // Scarcity cost only on the slice that consumes the cap, never on the full amount.
          r.scarce = true;
          const pBind = ctx.cfg.pBind ?? estimatePBind(used, earned, b.capPaise);
          r.pBind = pBind;
          r.cCap = Math.round(aUsed * (rate - (b.displacedRate || 0)) * pBind);
        }
        if (raw > capLeft && capLeft > 0) {
          const first = Math.floor(aUsed / 100) * 100;
          if (first > 0 && first < A) r.split = { firstPaise: first, restPaise: A - first };
        }
        if (capLeft === 0) r.notes.push('Cap used up');
      }
      const tier = tierTopUp(ctx, account, spend, b);
      if (tier?.extra > 0) {
        earned += tier.extra;
        r.notes.push(`${tier.bucket.label} on ${formatINR(tier.above)}`);
      } else if (tier) {
        r.notes.push(`${formatINR(tier.leftToTier)} more this ${tier.bucket.tier.period === 'stmt_cycle' ? 'statement' : 'month'} for ${tier.bucket.label}`);
      }
      const h = ctx.cfg.haircuts[b.currency] ?? 1;
      r.vEarn = Math.round(h * earned);
    } else {
      r.bucketLabel = 'No rewards on this spend';
    }
  }

  // Fees and surcharges
  const fees = feesFor(ctx, account, spend);
  r.cFees = fees.cost;
  r.notes.push(...fees.notes);

  // 10% instant bank sale (eligible core cards only)
  const sale = ctx.sales[account.bank];
  if (sale && account.instantSaleEligible) {
    const v = Math.round((ctx.cfg.haircuts.instant ?? 1) * Math.min(pct(A, ctx.rules.instantSale?.rate ?? 0.1), sale.capPaise));
    r.vBenefit += v;
    r.saleValue = v;
  }

  // Non-movie benefits (e.g. EazyDiner)
  for (const b of ctx.rules.benefits || []) {
    if (b.kind === 'movie' || b.accountId !== account.id) continue;
    if (b.merchants && !b.merchants.includes(spend.merchant)) continue;
    if (b.minTxnPaise && A < b.minTxnPaise) continue;
    if (b.perMonth && benefitUses(ctx, b.id) >= b.perMonth) continue;
    const v = Math.min(pct(A, b.pct), b.maxPaise);
    r.vBenefit += v;
    r.benefitId = b.id;
    r.benefitLabel = b.label;
  }

  // Gate pressure (only active gates with a value B > 0)
  for (const gate of ctx.rules.gates || []) {
    if (gate.accountId !== account.id || !ctx.cfg.activeGates.includes(gate.id)) continue;
    const B = ctx.cfg.gateValues[gate.id] ?? gate.defaultValuePaise ?? 0;
    if (!(B > 0) || !gateCounts(ctx.rules, gate, spend)) continue;
    const g = gateProgressCtx(ctx, gate);
    const s = Math.max(0, g.T - g.P - g.N);
    if (s > 0) {
      const v = Math.round((B * Math.min(A, s)) / s);
      r.vGate += v;
      r.gates = [...(r.gates || []), { id: gate.id, label: gate.label, valuePaise: v, remainingPaise: s }];
    }
  }

  // Risk: decline risk near the available limit
  const avail = availFromCtx(ctx, account);
  if (avail && avail.estimated) {
    r.availEstimated = avail.availPaise;
    if (A > avail.availPaise) {
      r.cRisk = pct(A, 0.01);
      r.warnings.push(`May exceed limit (≈${formatINR(avail.availPaise)} available, estimated)`);
    }
  } else if (avail) {
    if (A > avail.availPaise) {
      r.eligible = false;
      r.warnings.push(`Over available limit (${formatINR(avail.availPaise)})`);
    } else if (A > 0.9 * avail.availPaise) {
      r.cRisk = pct(A, 0.01);
      r.warnings.push('Close to available limit');
    }
  }

  r.score = r.vEarn + r.vUnlock + r.vGate + r.vBenefit - r.cCap - r.cFees - r.cRisk;
  return r;
}

function routesFor(account, spend) {
  if (account.fallbackOnly) return [];
  const mode = spend.mode;
  if (mode === 'qr') {
    if (!account.upi) return [];
    return account.unlock ? ['upi_supermoney', 'upi_other'] : ['upi_other'];
  }
  if (account.unlock) return spend.upiOk ? [mode, 'upi_supermoney'] : [mode];
  return [mode];
}

function compare(a, b) {
  const d = b.score - a.score;
  // Tie-break within Rs 1: prefer an uncapped or merchant-locked card over a capped universal one.
  if (Math.abs(d) <= 100 && a.scarce !== b.scarce) return a.scarce ? 1 : -1;
  return d;
}

function ladderFor(ctx, spend, results) {
  const A = spend.amountPaise;
  const generic = !spend.merchant || spend.merchant === 'Movies';
  const steps = [];
  // Lower ladder step first; within a step, the bigger offer first.
  const movieBenefits = (ctx.rules.benefits || []).filter((b) => b.kind === 'movie').sort((a, b) => a.ladder - b.ladder || (b.maxPaise || 0) - (a.maxPaise || 0));
  for (const b of movieBenefits) {
    const st = { step: b.ladder, benefitId: b.id, accountId: b.accountId, platform: b.platform, label: b.label, eligible: true, why: '' };
    const fail = (why) => {
      if (st.eligible) {
        st.eligible = false;
        st.why = why;
      }
    };
    if (!generic && spend.merchant !== b.platform) fail(`Only on ${b.platform}`);
    if (!results.some((r) => r.accountId === b.accountId)) fail('Card not usable for this payment');
    const uses = benefitUses(ctx, b.id);
    if (uses >= b.perMonth) fail(`Used ${uses}/${b.perMonth} this month`);
    if (b.validUntil && ctx.now >= endOfIstDay(b.validUntil)) fail(`Offer ended ${b.validUntil}`);
    if (b.gate) {
      const inGrace = b.graceUntil && ctx.now < endOfIstDay(b.graceUntil);
      if (!inGrace) {
        const gate = gateById(ctx.rules, b.gate);
        let spent;
        if (b.gateWindow === 'previous_quarter_ending_25') {
          spent = ctx.opts.priorQuarterSpend ?? sumGateSpend(ctx, gate, previousRange('quarter_ending_25', ctx.now)).P;
        } else if (b.gateWindow === 'previous_cal_quarter' || b.gateWindow === 'previous_cal_month') {
          spent = sumGateSpend(ctx, gate, previousRange(b.gateWindow.slice(9), ctx.now)).P;
        } else {
          spent = ctx.opts.prior3MonthsSpend ?? sumGateSpend(ctx, gate, periodRange('prior_3_months', ctx.now)).P;
        }
        st.gateSpendPaise = spent;
        if (spent < gate.targetPaise) fail(`Needs ${formatINR(gate.targetPaise)} spend (have ${formatINR(spent)})`);
      }
    }
    st.valuePaise = b.type === 'bogo' ? Math.min(Math.floor(A / 2), b.maxPaise) : Math.min(pct(A, b.pct), b.maxPaise);
    steps.push(st);
  }
  // Step 4: highest-scoring 5% card with cap left
  // The owner's two 5% cards, plus any card with a 5%+ bucket for movie platforms or the movies category.
  const MOVIE_SITES = ['BookMyShow', 'District', 'PVR', 'INOX'];
  const moviePlatform = (account) =>
    account.id === 'HDFC_MILL'
      ? 'BookMyShow'
      : (account.buckets || []).find((b) => effRate(b) >= 0.05 && (b.merchants || []).some((m) => MOVIE_SITES.includes(m)))?.merchants.find((m) => MOVIE_SITES.includes(m));
  const fiveIds = ['SBI_CB', 'HDFC_MILL'];
  for (const a of ctx.rules.accounts) {
    if (fiveIds.includes(a.id)) continue;
    if ((a.buckets || []).some((b) => effRate(b) >= 0.05 && ((b.categories || []).includes('movies') || (b.merchants || []).some((m) => MOVIE_SITES.includes(m))))) fiveIds.push(a.id);
  }
  let best = null;
  for (const id of fiveIds) {
    const account = accountById(ctx.rules, id);
    if (!account) continue;
    const merchant = generic ? moviePlatform(account) || spend.merchant : spend.merchant;
    const r = scoreRoute(ctx, account, { ...spend, merchant, channel: 'online' });
    if (!r.eligible || !(r.capLeftBefore > 0) || effRate(account.buckets.find((x) => x.id === r.bucketId) || { rate: 0 }) < 0.05) continue;
    if (!best || compare(best, r) > 0) best = r;
  }
  steps.push({
    step: 4,
    benefitId: null,
    accountId: best?.accountId ?? null,
    platform: best ? moviePlatform(accountById(ctx.rules, best.accountId)) || 'any online booking' : null,
    label: '5% card with cap left',
    eligible: !!best,
    why: best ? '' : 'No 5% cap left',
    result: best,
  });
  return steps;
}

/**
 * Rank every usable card for a spend.
 * spend: { amountPaise, merchant, category, mode: 'online'|'pos'|'qr', forex?, upiOk? }
 * opts:  { now (required for determinism), sales: { HDFC: true | {capPaise} }, pBind, config,
 *          priorQuarterSpend (paise, BookMyShow quarter gate), prior3MonthsSpend (paise, District BOGO gate),
 *          excludeAccounts: [...ids] }
 */
export function rankCards(spend, state, rules, opts = {}) {
  const ctx = makeCtx(state, rules, opts);
  const s = normalizeSpend(spend);
  if (s.day == null) s.day = istDay(ctx.now);
  const exclude = new Set(opts.excludeAccounts || []);
  let results = [];
  for (const account of rules.accounts) {
    if (exclude.has(account.id)) continue;
    const routes = routesFor(account, s);
    let best = null;
    const alts = [];
    for (const ch of routes) {
      const r = scoreRoute(ctx, account, { ...s, channel: ch });
      alts.push(r);
      if (r.eligible && (!best || r.score > best.score)) best = r;
    }
    if (best) {
      best.routes = alts;
      results.push(best);
    }
  }
  if (!results.length) {
    const fb = rules.accounts.find((a) => a.fallbackOnly && !exclude.has(a.id));
    if (fb && s.mode !== 'qr') results.push({ ...scoreRoute(ctx, fb, { ...s, channel: s.mode }), fallback: true });
  }
  results.sort(compare);

  let ladder = null;
  if (s.category === 'movies' && s.amountPaise > 0) {
    ladder = ladderFor(ctx, s, results);
    const win = ladder.find((st) => st.eligible);
    if (win) {
      let winner;
      if (win.step === 4) {
        winner = win.result;
        winner.routes = [winner];
        results = results.filter((r) => r.accountId !== winner.accountId);
      } else {
        winner = results.find((r) => r.accountId === win.accountId);
        results = results.filter((r) => r !== winner);
        winner.vBenefit += win.valuePaise;
        winner.score += win.valuePaise;
        winner.benefitId = win.benefitId;
        winner.benefitLabel = win.label;
      }
      winner.ladderStep = win.step;
      winner.platform = win.platform;
      results.unshift(winner);
    }
  }

  const top = results[0] || null;
  if (top?.split && !opts.noSplit) {
    const second = rankCards({ ...s, amountPaise: top.split.restPaise }, state, rules, {
      ...opts,
      excludeAccounts: [...exclude, top.accountId],
      noSplit: true,
    }).top;
    if (second) top.split.second = { accountId: second.accountId, last4: second.last4, name: second.name, scorePaise: second.score };
  }
  results.forEach((r, i) => {
    r.rank = i + 1;
    r.effRate = s.amountPaise > 0 ? r.score / s.amountPaise : 0;
    r.reason = reasonFor(r, rules);
  });
  return { spend: s, picks: results, top, ladder, sm: ctx.sm, now: new Date(ctx.now).toISOString() };
}

function reasonFor(r, rules) {
  const parts = [];
  if (r.ladderStep && r.ladderStep < 4) parts.push(`${r.benefitLabel} — book on ${r.platform}`);
  else if (r.ladderStep === 4) parts.push(`${r.bucketLabel} on ${r.platform}`);
  else if (r.bucketLabel) parts.push(r.bucketLabel);
  if (r.vUnlock > 0) parts.push(`unlocks ${formatINR(r.vUnlock)} stuck cashback`);
  if (r.saleValue) parts.push(`10% sale ${formatINR(r.saleValue)}`);
  if (r.benefitLabel && !r.ladderStep) parts.push(r.benefitLabel);
  if (r.gates?.length) parts.push(...r.gates.map((g) => `${g.label} +${formatINR(g.valuePaise)}`));
  if (r.capLeftAfter != null && r.capPaise) parts.push(`${formatINR(r.capLeftAfter)} cap left after`);
  if (r.cFees > 0) parts.push(`${formatINR(r.cFees)} fees`);
  if (r.notes.length) parts.push(...r.notes.filter((n) => !parts.includes(n)));
  if (r.warnings.length) parts.push(...r.warnings);
  return parts.join(' · ') || rules.currencyLabels?.[r.currency] || '';
}

// ---------------------------------------------------------------- screens: Now, gates, Vault, Inbox

export const NOW_TILES = [
  { id: 'amazon', label: 'Amazon', merchant: 'Amazon', category: 'shopping', mode: 'online', amountPaise: 200000 },
  { id: 'flipkart', label: 'Flipkart', merchant: 'Flipkart', category: 'shopping', mode: 'online', amountPaise: 200000 },
  { id: 'myntra', label: 'Myntra', merchant: 'Myntra', category: 'apparel', mode: 'online', amountPaise: 250000 },
  { id: 'swiggy', label: 'Swiggy', merchant: 'Swiggy', category: 'food_delivery', mode: 'online', amountPaise: 60000 },
  { id: 'zomato', label: 'Zomato', merchant: 'Zomato', category: 'food_delivery', mode: 'online', amountPaise: 60000 },
  { id: 'blinkit', label: 'Blinkit', merchant: 'Blinkit', category: 'groceries', mode: 'online', amountPaise: 80000 },
  { id: 'zepto', label: 'Zepto', merchant: 'Zepto', category: 'groceries', mode: 'online', amountPaise: 80000 },
  { id: 'uber', label: 'Uber', merchant: 'Uber', category: 'cab', mode: 'online', amountPaise: 35000 },
  { id: 'rapido', label: 'Rapido', merchant: 'Rapido', category: 'cab', mode: 'online', amountPaise: 15000 },
  { id: 'movies', label: 'Movies', merchant: 'Movies', category: 'movies', mode: 'online', amountPaise: 60000 },
  { id: 'offline_qr', label: 'Offline QR', merchant: 'Offline QR', category: 'other', mode: 'qr', amountPaise: 50000 },
  { id: 'utilities', label: 'Utilities', merchant: 'Utilities', category: 'utilities', mode: 'online', amountPaise: 250000 },
];

export function nowCards(state, rules, opts = {}) {
  return NOW_TILES.map((tile) => ({ tile, result: rankCards(tile, state, rules, opts) }));
}

export function gatesStatus(state, rules, opts = {}) {
  const ctx = makeCtx(state, rules, opts);
  return (rules.gates || []).map((gate) => {
    const g = gateProgressCtx(ctx, gate);
    return {
      id: gate.id,
      label: gate.label,
      accountId: gate.accountId,
      targetPaise: g.T,
      confirmedPaise: g.P,
      pendingPaise: g.N,
      remainingPaise: Math.max(0, g.T - g.P - g.N),
      progress: Math.min(1, (g.P + g.N) / g.T),
      met: g.P + g.N >= g.T,
      active: ctx.cfg.activeGates.includes(gate.id),
      valuePaise: ctx.cfg.gateValues[gate.id] ?? gate.defaultValuePaise ?? 0,
      windowKey: g.range.key,
      windowEnd: g.range.end.toISOString(),
    };
  });
}

export function vaultSummary(state, rules, opts = {}) {
  const ctx = makeCtx(state, rules, opts);
  return rules.accounts.map((account) => {
    const cycle = periodRange('stmt_cycle', ctx.now, account);
    const year = periodRange('card_year', ctx.now, account);
    let cycleSpend = 0;
    let yearSpend = 0;
    for (const t of ctx.txnsFor(account.id)) {
      const A = Number(t.amount_paise);
      if (inRange(t, cycle)) cycleSpend += A;
      if (inRange(t, year) && normCategory(t.category) !== 'card_bill') yearSpend += A;
    }
    const buckets = account.buckets
      .filter((b) => b.capPaise)
      .filter((b, i, arr) => arr.findIndex((x) => (x.capGroup || x.id) === (b.capGroup || b.id)) === i)
      .map((b) => {
        const used = capUsed(ctx, account, b);
        return { id: b.capGroup || b.id, label: b.capGroup ? 'Shared cashback cap' : b.label, usedPaise: used, capPaise: b.capPaise, period: b.period, key: periodKey(b.period, ctx.now, account) };
      });
    const exp = expiryEnd(account);
    const daysLeft = Math.floor((exp - ctx.now) / (24 * HOUR));
    return {
      id: account.id,
      name: account.name,
      short: account.short,
      bank: account.bank,
      type: account.type,
      network: account.network,
      last4: account.last4,
      aliases: account.aliases,
      expiry: account.expiry,
      expiresInDays: daysLeft,
      expirySoon: daysLeft <= 240,
      limitPool: account.limitPool,
      limitPaise: account.limitPool ? rules.limitPools[account.limitPool].limitPaise : null,
      dailyLimits: account.dailyLimits || null,
      avail: availFromCtx(ctx, account),
      cycle: { key: cycle.key, start: cycle.start.toISOString(), end: cycle.end.toISOString(), spendPaise: cycleSpend },
      stmtDay: account.stmtDay,
      statement: statementInfo(account, ctx.now),
      bill: billStatus(state, rules, account, ctx.now),
      buckets,
      perks: account.perks || [],
      asOf: account.asOf || null,
      fee: { ...account.fee, yearKey: year.key, yearSpendPaise: yearSpend, progress: account.fee.waiverSpendPaise ? Math.min(1, yearSpend / account.fee.waiverSpendPaise) : 1 },
    };
  });
}

export function inboxItems(state, rules, opts = {}) {
  const now = toMs(opts.now ?? Date.now());
  const txns = (Array.isArray(state?.txns) ? state.txns : []).filter(Boolean);
  const smId = rules ? smAccountOf(rules)?.id : 'AXIS_SM';
  const untagged = txns
    .filter((t) => t.account_id === smId && t.channel === 'upi_unknown' && t.status !== 'declined' && t.status !== 'deleted')
    .sort((a, b) => toMs(b.txn_ts) - toMs(a.txn_ts));
  const stale = txns
    .filter((t) => t.status === 'pending' && (t.source || 'manual').startsWith('manual') && now - toMs(t.txn_ts) > 24 * HOUR)
    .sort((a, b) => toMs(a.txn_ts) - toMs(b.txn_ts));
  const unparsedCount = Number(state?.inbox?.unparsedCount ?? state?.unparsedCount ?? 0);
  // Only the current super.money statement cycle feeds the unlock meter; older untagged rows are history.
  const sm = rules ? smAccountOf(rules) : null;
  const cycle = sm ? periodRange('stmt_cycle', now, sm) : null;
  const inCycle = (t) => !cycle || (toMs(t.txn_ts) >= cycle.start.getTime() && toMs(t.txn_ts) < cycle.end.getTime());
  const untaggedCurrent = untagged.filter(inCycle);
  const untaggedOlder = untagged.filter((t) => !inCycle(t));
  // The badge counts what you can act on in the app (parser backlog is shown separately).
  return { untagged, untaggedCurrent, untaggedOlder, stale, unparsedCount, count: untaggedCurrent.length + stale.length };
}

/** Per-account statement-cycle windows for the cycle_close action. */
export function cycleWindows(rules, opts = {}) {
  const now = opts.now ?? Date.now();
  return rules.accounts.map((a) => {
    const r = previousRange('stmt_cycle', now, a);
    return { account_id: a.id, period_key: r.key, start: r.start.toISOString(), end: r.end.toISOString() };
  });
}

/**
 * Best guess at a found card's type from its e-mails' subjects and text (statement e-mails often name the product).
 * Returns { id, guessed } where guessed is false when it fell back to the bank's general credit/debit type.
 */
export function guessCardType(types, bank, kind, hint) {
  const pool = (types || []).filter((t) => t.bank === bank && t.type === kind);
  const text = String(hint || '');
  let best = null;
  for (const t of pool) {
    if (/^Other |\(standard\)/.test(t.name)) continue;
    const phrase = t.name
      .replace(/\(.*?\)/g, ' ')
      .replace(/\b(?:HDFC|SBI|ICICI|Axis|Bank|Card|Credit|Debit|Edition|Metal)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (phrase.length < 3) continue;
    const re = new RegExp(`(?:^|[^A-Za-z0-9])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+')}(?![A-Za-z0-9])`, 'i');
    if (re.test(text) && (!best || phrase.length > best.len)) best = { id: t.id, len: phrase.length };
  }
  if (best) return { id: best.id, guessed: true };
  const general = pool.find((t) => (kind === 'debit' ? /\(standard\)/ : /^Other /).test(t.name)) || pool.find((t) => /^Other |\(standard\)/.test(t.name));
  return { id: general?.id || null, guessed: false };
}
