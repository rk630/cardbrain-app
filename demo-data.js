// Demo Mode: realistic, anonymised sample ledger for testing the PWA without a backend.
// Deterministic for a given `now` (seeded PRNG), spread over the last ~110 days across all 4 banks.
// Card numbers and limits come from the rulebook passed in, so the public build shows only placeholders.

import { istParts, istDate } from './engine.js';

function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Recurring spend patterns: [account, everyDays, minRs, maxRs, merchant, merchantRaw, category, channel] */
const PATTERNS = [
  ['ICICI_APAY', 9, 450, 4200, 'Amazon', 'WWW.AMAZON.IN', 'shopping', 'online'],
  ['ICICI_APAY', 30, 1800, 2700, 'BESCOM', 'AMAZON PAY BESCOM BILL', 'utilities', 'online'],
  ['ICICI_APAY', 30, 599, 599, 'Airtel', 'AMAZON PAY AIRTEL', 'telecom', 'online'],
  ['AXIS_FK', 28, 1400, 3600, 'Myntra', 'MYNTRA DESIGNS', 'apparel', 'online'],
  ['AXIS_FK', 15, 700, 3100, 'Flipkart', 'FLIPKART INTERNET', 'shopping', 'online'],
  ['AXIS_FK', 7, 280, 720, 'Swiggy', 'RSP*SWIGGY', 'food_delivery', 'online'],
  ['AXIS_FK', 6, 180, 460, 'Uber', 'UBER INDIA', 'cab', 'online'],
  ['AXIS_SM', 2, 150, 900, 'Kirana', 'KIRANA STORE', 'groceries', 'upi_supermoney'],
  ['AXIS_SM', 4, 60, 420, 'Tea stall', 'UPI-TEA STALL', 'dining', 'upi_other'],
  ['AXIS_SM', 6, 450, 1600, 'Pharmacy', 'APOLLO PHARMACY', 'health', 'pos'],
  ['AXIS_PRIV', 12, 1400, 3600, 'Restaurant', 'BARBEQUE NATION', 'dining', 'pos'],
  ['SBI_CB', 4, 380, 1250, 'Blinkit', 'BLINKIT COMMERCE', 'groceries', 'online'],
  ['SBI_CB', 8, 300, 820, 'Zomato', 'ETERNALLIMITED', 'food_delivery', 'online'],
  ['SBI_CB', 11, 350, 1100, 'Zepto', 'ZEPTO MARKETPLACE', 'groceries', 'online'],
  ['SBI_SS', 10, 1500, 4100, 'DMart', 'DMART AVENUE SUPERMARTS', 'groceries', 'pos'],
  ['SBI_SS', 14, 900, 2600, 'Restaurant', 'TRUFFLES CAFE', 'dining', 'pos'],
  ['HDFC_MILL', 13, 600, 2900, 'Amazon', 'AMAZON PAY INDIA', 'shopping', 'online'],
  ['HDFC_MILL', 20, 400, 1200, 'BookMyShow', 'BIGTREE ENTERTAINMENT', 'movies', 'online'],
  ['ICICI_RUBYX', 5, 120, 650, 'Cafe', 'UPI-CHAI POINT', 'dining', 'upi_other'],
  ['ICICI_RUBYX', 45, 9000, 14000, 'PolicyBazaar', 'POLICYBAZAAR INSURANCE', 'insurance', 'online'],
  ['HDFC_DC', 12, 900, 3100, 'Grocery store', 'MORE RETAIL', 'groceries', 'pos'],
  ['SBI_DC', 21, 100, 300, 'Metro', 'NCMC METRO', 'transit_tolls', 'pos'],
];

/** Share of each limit pool still available in the demo. */
const AVAIL_SHARE = { AXIS: 0.62, SBI: 0.77, HDFC_MILL: 0.88, ICICI_APAY: 0.91, ICICI_RUBYX: 0.93 };

export function makeDemoState(now, rules) {
  if (!rules?.accounts) throw new Error('makeDemoState needs the rulebook');
  const nowMs = now instanceof Date ? now.getTime() : Date.parse(now);
  const acct = Object.fromEntries(rules.accounts.map((a) => [a.id, a]));
  /** Card last-4 a payment would show: the UPI card for UPI channels, else the primary card. */
  const l4 = (id, channel = '') => {
    const a = acct[id];
    return channel.startsWith('upi') && a.upiLast4 ? a.upiLast4 : a.last4[0];
  };
  const p = istParts(nowMs);
  const rand = prng(p.y * 10000 + p.m * 100 + p.d);
  const between = (a, b) => Math.round(a + rand() * (b - a));
  const txns = [];
  let n = 0;
  const id = () => `demo-t${++n}`;
  const at = (daysAgo, hour) => {
    const base = istDate(p.y, p.m, p.d - daysAgo, hour, between(0, 59));
    return Math.min(base.getTime(), nowMs - 5 * 60000);
  };
  const push = (o) => {
    const ts = new Date(o.ts).toISOString();
    txns.push({
      txn_id: o.txn_id || id(),
      source: o.source || 'gmail',
      source_ref: o.source_ref || `demo-msg-${n}`,
      status: o.status || 'confirmed',
      account_id: o.account_id,
      card_last4: o.card_last4,
      txn_ts: ts,
      amount_paise: o.amount_paise,
      currency: o.currency || 'INR',
      fx_amount: o.fx_amount ?? null,
      merchant_raw: o.merchant_raw,
      merchant: o.merchant,
      category: o.category,
      channel: o.channel,
      avail_limit_paise: o.avail_limit_paise ?? null,
      linked_txn_id: o.linked_txn_id || '',
      boundary: '',
      override: '',
      note: o.note || '',
      created_at: ts,
      updated_at: ts,
    });
  };

  for (const [account_id, every, min, max, merchant, merchant_raw, category, channel] of PATTERNS) {
    for (let d = 110 - Math.floor(rand() * every); d >= 1; d -= every) {
      push({
        account_id,
        card_last4: l4(account_id, channel),
        ts: at(d, between(9, 22)),
        amount_paise: between(min, max) * 100,
        merchant,
        merchant_raw,
        category,
        // super.money alerts only become upi_supermoney once tagged; everything older is tagged.
        channel,
        source: channel === 'upi_supermoney' ? 'manual+gmail' : 'gmail',
      });
    }
  }

  // One-offs: a Cleartrip trip, a District movie, a forex SaaS bill, a refund
  push({ account_id: 'AXIS_FK', card_last4: l4('AXIS_FK'), ts: at(52, 21), amount_paise: 684000, merchant: 'Cleartrip', merchant_raw: 'CLEARTRIP PVT LTD', category: 'travel', channel: 'online' });
  push({ account_id: 'AXIS_PRIV', card_last4: acct.AXIS_PRIV.aliases?.[0] ?? l4('AXIS_PRIV'), ts: at(40, 19), amount_paise: 64000, merchant: 'District', merchant_raw: 'DISTRICT MOVIES', category: 'movies', channel: 'online' });
  push({ account_id: 'ICICI_APAY', card_last4: l4('ICICI_APAY'), ts: at(18, 1), amount_paise: null, currency: 'USD', fx_amount: 2000, merchant: 'SaaS', merchant_raw: 'OPENAI *CHATGPT SUBSCR', category: 'other', channel: 'online' });
  const refundOf = txns.find((t) => t.account_id === 'HDFC_MILL' && t.merchant === 'Amazon');
  if (refundOf) {
    push({ account_id: 'HDFC_MILL', card_last4: l4('HDFC_MILL'), ts: Math.min(Date.parse(refundOf.txn_ts) + 4 * 86400000, nowMs - 3600000), amount_paise: -refundOf.amount_paise, merchant: 'Amazon', merchant_raw: 'AMAZON PAY INDIA', category: 'shopping', channel: 'online', linked_txn_id: refundOf.txn_id, note: 'Refund' });
  }

  // Inbox: two untagged super.money alerts, one stale manual log, one fresh manual log
  push({ account_id: 'AXIS_SM', card_last4: l4('AXIS_SM'), ts: at(1, 8), amount_paise: 34000, merchant: 'KIRANA STORE', merchant_raw: 'KIRANA STORE', category: 'groceries', channel: 'upi_unknown' });
  push({ account_id: 'AXIS_SM', card_last4: l4('AXIS_SM'), ts: at(0, 8), amount_paise: 12500, merchant: 'VEG MARKET', merchant_raw: 'VEG MARKET', category: 'groceries', channel: 'upi_unknown' });
  push({ account_id: 'SBI_CB', card_last4: l4('SBI_CB'), ts: nowMs - 30 * 3600000, amount_paise: 64000, merchant: 'Zepto', merchant_raw: 'Zepto', category: 'groceries', channel: 'online', status: 'pending', source: 'manual' });
  push({ account_id: 'AXIS_FK', card_last4: l4('AXIS_FK'), ts: nowMs - 2 * 3600000, amount_paise: 41800, merchant: 'Swiggy', merchant_raw: 'Swiggy', category: 'food_delivery', channel: 'online', status: 'pending', source: 'manual' });

  // Latest available limit per pool rides on the newest confirmed alert of that pool
  for (const [pool, share] of Object.entries(AVAIL_SHARE)) {
    if (!rules.limitPools?.[pool]) continue;
    const avail = Math.round((rules.limitPools[pool].limitPaise * share) / 100) * 100;
    const latest = txns
      .filter((t) => acct[t.account_id]?.limitPool === pool && t.status === 'confirmed' && t.amount_paise > 0)
      .sort((a, b) => Date.parse(b.txn_ts) - Date.parse(a.txn_ts))[0];
    if (latest) latest.avail_limit_paise = avail;
  }

  txns.sort((a, b) => Date.parse(a.txn_ts) - Date.parse(b.txn_ts));
  return {
    demo: true,
    serverTime: new Date(nowMs).toISOString(),
    lastIngestAt: new Date(nowMs - 4 * 60000).toISOString(),
    schemaVersion: 1,
    txns,
    benefits: [],
    cycles: [],
    monthly: [],
    merchantRules: [],
    config: { active_gates: ['hdfc_dc_lounge'], gate_values: { hdfc_dc_lounge: 100000 } },
    inbox: {
      unparsedCount: 1,
      unparsed: [
        {
          message_id: 'demo-unparsed-1',
          received_at: new Date(nowMs - 26 * 3600000).toISOString(),
          from: 'alerts@example.bank.in',
          subject: 'Transaction update on your card',
          snippet: 'Dear Customer, INR 1,249.00 was charged on card XX0000 at SAMPLE MERCHANT on 05-12-2026 18:40. Avl Lmt INR 41,000.00',
          reason: 'no_pattern',
        },
      ],
    },
  };
}
