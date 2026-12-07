// "Sign in with Google" mode: the phone is its own backend. Same actions and response shapes as the Apps Script
// backend (backend/Code.gs), but the ledger lives on this device (IndexedDB, backed up to the user's own Google
// Drive app folder) and Gmail is read directly with the user's Google sign-in. No server, no Sheet.
//
// Pure and testable: storage and Gmail are passed in.
//   store: { load(): Promise<db|null>, save(db): Promise }
//   gmail: { list(query, pageToken) -> { ids: [], next }, get(id) -> { id, from, subject, plain, html, receivedAt } }

import core from './core.js';

const DAY = 86400;
const clone = (x) => JSON.parse(JSON.stringify(x));

export function emptyDb(nowMs = Date.now()) {
  return {
    v: 1,
    txns: [],
    merchantRules: core.seedRuleObjects(),
    cycles: [],
    benefits: [],
    unparsed: [],
    bills: [],
    seen: {}, // Gmail message ids already handled (transaction, bill or skipped)
    profile: { accounts: {}, limitPools: {} },
    config: {
      haircuts: { real: 1, apay_wallet: 1, millennia_cp: 0.98, sbi_rp: 0.95, icici_rp: 0.8, axis_edge: 0.7, instant: 1 },
      active_gates: [],
      gate_values: {},
      last_ingest_epoch: Math.floor(nowMs / 1000) - 2 * DAY,
      last_ingest_at: null,
      backfill_cursor: null,
    },
    updatedAt: new Date(nowMs).toISOString(),
  };
}

export function createLocalBackend({ store, gmail, now = () => Date.now(), onChange = () => {} }) {
  let db = null;
  const load = async () => {
    if (!db) {
      db = (await store.load()) || emptyDb(now());
      db.seen ||= {};
      db.unparsed ||= [];
      db.bills ||= [];
    }
    core.setCardMap(core.cardMapFromProfile(db.profile));
    return db;
  };
  const save = async () => {
    db.updatedAt = new Date(now()).toISOString();
    await store.save(db);
    onChange(db);
  };
  const nowIso = () => new Date(now()).toISOString();

  /** A bank from a card id (HDFC_MILLENNIA -> HDFC). */
  const bankOfId = (id) => {
    const b = String(id || '').split('_')[0];
    return core.KNOWN_BANKS.includes(b) ? b : null;
  };

  /** Alerts already read for a card that was later removed: offered again by "Find my cards". */
  function orphanAlerts() {
    const accounts = db.profile.accounts || {};
    return db.txns
      .filter((t) => t.source === 'gmail' && t.card_last4 && !accounts[t.account_id] && bankOfId(t.account_id))
      .map((t) => ({ bank: bankOfId(t.account_id), kind: /DEBIT|_DC$/.test(t.account_id) ? 'debit' : 'credit', reason: `unknown_card_${t.card_last4}`, received_at: t.txn_ts, subject: '', snippet: '' }));
  }

  function state() {
    const monthly = {};
    for (const t of db.txns) {
      if (t.status === 'declined' || t.status === 'deleted' || t.amount_paise == null || t.amount_paise === '') continue;
      const ymd = core.istYmd(new Date(t.txn_ts).getTime());
      const key = `${t.account_id}|${ymd[0]}-${String(ymd[1]).padStart(2, '0')}`;
      monthly[key] ||= { account_id: t.account_id, month: key.split('|')[1], spend_paise: 0, count: 0 };
      monthly[key].spend_paise += Number(t.amount_paise);
      monthly[key].count += 1;
    }
    const unparsed = db.unparsed.filter((u) => !!core.parseAlert({ from: u.from, subject: u.subject, body: String(u.snippet || '') }).unparsed);
    const n = now();
    return {
      ok: true,
      full: true,
      mode: 'google',
      serverTime: nowIso(),
      lastIngestAt: db.config.last_ingest_at,
      schemaVersion: 1,
      backendVersion: core.BACKEND_VERSION,
      ingestEveryMin: null,
      txns: clone(db.txns),
      monthly: Object.values(monthly),
      cycles: clone(db.cycles),
      benefits: clone(db.benefits),
      merchantRules: clone(db.merchantRules),
      bills: clone(db.bills.slice(-300)),
      profile: clone(db.profile),
      profileSource: 'sheet',
      discovered: core.discoverCards([...db.unparsed, ...orphanAlerts()], db.profile),
      config: { haircuts: db.config.haircuts, active_gates: db.config.active_gates, gate_values: db.config.gate_values, schema_version: 1 },
      inbox: {
        unparsedCount: unparsed.length,
        unparsed: unparsed.slice(-200).reverse().map((u) => ({ ...u })),
        untaggedCount: db.txns.filter((t) => core.SM_IDS.includes(t.account_id) && t.channel === 'upi_unknown' && t.status === 'confirmed').length,
        stalePendingCount: db.txns.filter((t) => t.status === 'pending' && n - new Date(t.txn_ts).getTime() > 864e5).length,
      },
    };
  }

  /** Port of applyReconcile_: match an alert to manual logs / earlier alerts. */
  function reconcile(row, stats) {
    const decision = core.reconcileAlert(row, db.txns);
    if (decision.action === 'skip') {
      stats.skipped++;
    } else if (decision.action === 'merge') {
      const target = db.txns.find((t) => t.txn_id === decision.id);
      if (target) Object.assign(target, decision.patch, { updated_at: nowIso() });
      stats.merged++;
    } else {
      const ins = { ...decision.row, created_at: nowIso(), updated_at: nowIso() };
      db.txns.push(ins);
      stats.inserted++;
    }
    return decision;
  }

  /** Port of ingestWindow_: read every alert e-mail in [after, before) and file it. */
  async function ingestWindow(afterEpoch, beforeEpoch) {
    const stats = { inserted: 0, merged: 0, unparsed: 0, skipped: 0, bills: 0, resolved: 0, maxEpoch: 0 };
    const q = core.gmailQuery(afterEpoch, beforeEpoch);
    const ids = [];
    let next;
    do {
      const page = await gmail.list(q, next);
      ids.push(...page.ids);
      next = page.next;
    } while (next && ids.length < 5000);
    // Alerts that could not be read before (e.g. a card added later) are retried on every check, wherever they are.
    // So are all alerts of a card that was just added (found by "Find my cards"), however old.
    const cardMap = core.cardMapFromProfile(db.profile);
    const nowKnown = (u) => {
      const m = String(u.reason || '').match(/unknown_card_(\d{4})$/);
      return !!m && !!(cardMap[core.bankFromSender(u.from)] || {})[m[1]];
    };
    const retry = new Set(ids);
    for (const u of [...db.unparsed.slice(-200), ...db.unparsed.filter(nowKnown)]) {
      if (!u.message_id.startsWith('sms:') && !retry.has(u.message_id)) {
        retry.add(u.message_id);
        ids.push(u.message_id);
      }
    }
    const unparsedIds = new Set(db.unparsed.map((u) => u.message_id));
    const billIds = new Set(db.bills.map((b) => b.message_id));
    const todo = ids.filter((id) => !db.seen[id] && !billIds.has(id));
    stats.skipped += ids.length - todo.length;
    // Small batches, oldest first (Gmail lists newest first): if Google stops answering, what was read is kept.
    todo.reverse();
    for (let c = 0; c < todo.length; c += 30) {
    const msgs = (await mapLimit(todo.slice(c, c + 30), 3, (id) => gmail.get(id))).filter(Boolean);
    msgs.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
    for (const m of msgs) {
      stats.maxEpoch = Math.max(stats.maxEpoch, Math.floor(Date.parse(m.receivedAt) / 1000));
      const plain = m.plain || '';
      const parsed = core.parseAlert({
        id: m.id,
        from: m.from,
        subject: m.subject,
        body: plain,
        html: core.looksEmpty(core.normalizeText(plain)) ? m.html || '' : '',
        receivedAt: m.receivedAt,
        source: 'gmail',
      });
      if (unparsedIds.has(m.id)) {
        if (parsed.unparsed) {
          stats.skipped++;
          continue;
        }
        db.unparsed = db.unparsed.filter((u) => u.message_id !== m.id);
        unparsedIds.delete(m.id);
        stats.resolved++;
      }
      if (parsed.unparsed) {
        db.unparsed.push({
          message_id: m.id,
          received_at: m.receivedAt,
          from: m.from,
          subject: m.subject,
          snippet: String(parsed.text || core.normalizeText(plain)).slice(0, 600),
          reason: parsed.unparsed,
          created_at: nowIso(),
        });
        unparsedIds.add(m.id);
        stats.unparsed++;
        continue;
      }
      db.seen[m.id] = 1;
      if (parsed.skip) {
        stats.skipped++;
        continue;
      }
      if (parsed.bill) {
        db.bills.push({ ...parsed.bill, created_at: nowIso() });
        billIds.add(m.id);
        stats.bills++;
        continue;
      }
      reconcile(core.enrichRow(parsed.row, db.merchantRules), stats);
    }
    }
    return stats;
  }

  /** If Gmail stops answering half-way, keep what was read (already-read e-mails are skipped next time). */
  async function keepProgress(fn) {
    try {
      return await fn();
    } catch (e) {
      await save();
      throw e;
    }
  }

  const actions = {
    state: async () => state(),

    async ingest() {
      const last = Number(db.config.last_ingest_epoch) || Math.floor(now() / 1000) - DAY;
      const res = await keepProgress(() => ingestWindow(last - 3600, null));
      db.config.last_ingest_epoch = Math.max(last, res.maxEpoch || 0, Math.floor(now() / 1000) - 60);
      db.config.last_ingest_at = nowIso();
      await save();
      return { ok: true, ...res };
    },

    async backfill(req) {
      const nowSec = Math.floor(now() / 1000);
      const days = Math.max(1, Math.min(400, Number(req.days) || 120));
      let cursor = req.reset || !db.config.backfill_cursor ? nowSec - days * DAY : Number(db.config.backfill_cursor);
      const end = Math.min(nowSec, cursor + 15 * DAY); // half a month per call, so the app can show progress
      db.config.backfill_cursor = cursor;
      const totals = await keepProgress(() => ingestWindow(cursor, end));
      cursor = end;
      const done = cursor >= nowSec;
      db.config.backfill_cursor = done ? null : cursor;
      if (done) db.config.last_ingest_at = nowIso();
      await save();
      return { ok: true, done, cursor: done ? null : new Date(cursor * 1000).toISOString(), totals };
    },

    async log(req) {
      const t = req.txn || {};
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(t.txn_id || ''))) return { ok: false, error: 'invalid_txn_id' };
      if (db.txns.some((x) => x.txn_id === t.txn_id)) return { ok: true, txn_id: t.txn_id, duplicate: true };
      const ts = nowIso();
      const manual = {
        txn_id: t.txn_id,
        source: 'manual',
        source_ref: `manual:${t.txn_id}`,
        status: 'pending',
        account_id: t.account_id,
        card_last4: String(t.card_last4 || ''),
        txn_ts: new Date(t.txn_ts).toISOString(),
        amount_paise: Number(t.amount_paise),
        currency: t.currency || 'INR',
        fx_amount: t.fx_amount == null ? '' : t.fx_amount,
        merchant_raw: String(t.merchant || '').slice(0, 120),
        merchant: String(t.merchant || '').slice(0, 120),
        category: core.normCategory(t.category).slice(0, 40),
        channel: t.channel || '',
        note: String(t.note || '').slice(0, 300),
        created_at: ts,
        updated_at: ts,
      };
      const alertRow = core.findAlertForManual(manual, db.txns);
      if (alertRow) {
        alertRow.source = `manual+${alertRow.source}`;
        alertRow.channel = manual.channel || alertRow.channel;
        alertRow.category = manual.category || alertRow.category;
        if (manual.merchant) alertRow.merchant = manual.merchant;
        alertRow.updated_at = ts;
        await save();
        return { ok: true, txn_id: alertRow.txn_id, replaced: manual.txn_id, merged: true };
      }
      db.txns.push(manual);
      await save();
      return { ok: true, txn_id: manual.txn_id };
    },

    async update(req) {
      const patch = req.patch || {};
      if (patch.status && !core.VALID_STATUSES.includes(patch.status)) return { ok: false, error: 'invalid_status' };
      if (patch.channel && !core.VALID_CHANNELS.includes(patch.channel)) return { ok: false, error: 'invalid_channel' };
      const t = db.txns.find((x) => x.txn_id === req.txn_id);
      if (!t) return { ok: false, error: 'not_found' };
      for (const k of ['status', 'channel', 'category', 'merchant', 'note', 'override', 'account_id', 'boundary']) {
        if (patch[k] !== undefined) t[k] = String(patch[k]).slice(0, 300);
      }
      if (patch.category !== undefined) t.category = core.normCategory(patch.category);
      t.updated_at = nowIso();
      await save();
      return { ok: true, txn_id: req.txn_id };
    },

    async benefit(req) {
      const b = req.benefit || {};
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(b.use_id || '')) || !b.benefit_id) return { ok: false, error: 'invalid_benefit' };
      const exists = db.benefits.some((r) => r.use_id === b.use_id);
      if (!exists) {
        db.benefits.push({
          use_id: b.use_id,
          benefit_id: String(b.benefit_id),
          account_id: String(b.account_id || ''),
          ts: new Date(b.ts || now()).toISOString(),
          value_paise: Number(b.value_paise) || 0,
          note: String(b.note || '').slice(0, 200),
          created_at: nowIso(),
        });
        await save();
      }
      return { ok: true, use_id: b.use_id, duplicate: exists };
    },

    async rule(req) {
      const r = req.rule || {};
      if (!r.pattern || !r.merchant) return { ok: false, error: 'invalid_rule' };
      if (r.match === 'regex') {
        try {
          new RegExp(r.pattern, 'i');
        } catch {
          return { ok: false, error: 'invalid_regex' };
        }
      }
      const obj = {
        priority: Number(r.priority) || 5,
        pattern: String(r.pattern),
        match: r.match === 'regex' ? 'regex' : 'contains',
        merchant: String(r.merchant),
        category: String(r.category || 'other'),
        channel_hint: String(r.channel_hint || ''),
        enabled: r.enabled === false ? 'FALSE' : 'TRUE',
      };
      const i = db.merchantRules.findIndex((x) => x.pattern === obj.pattern);
      if (i >= 0) db.merchantRules[i] = obj;
      else db.merchantRules.push(obj);
      await save();
      return { ok: true, [i >= 0 ? 'updated' : 'created']: true };
    },

    async sms(req) {
      const text = String(req.text || '').slice(0, 2000);
      if (!text) return { ok: false, error: 'empty' };
      const id = `sms:${core.hashString(text)}`;
      const receivedAt = req.receivedAt || nowIso();
      const parsed = core.parseAlert({ id, from: '', subject: '', body: text, receivedAt, source: 'sms' });
      if (parsed.skip) return { ok: true, skipped: parsed.skip };
      if (parsed.bill) {
        if (!db.bills.some((b) => b.message_id === id)) db.bills.push({ ...parsed.bill, created_at: nowIso() });
        await save();
        return { ok: true, bill: parsed.bill.kind };
      }
      if (parsed.unparsed) {
        db.unparsed.push({ message_id: id, received_at: receivedAt, from: 'sms', subject: '', snippet: core.normalizeText(text).slice(0, 400), reason: parsed.unparsed, created_at: nowIso() });
        await save();
        return { ok: true, unparsed: parsed.unparsed };
      }
      const decision = reconcile(core.enrichRow(parsed.row, db.merchantRules), { inserted: 0, merged: 0, skipped: 0 });
      await save();
      return { ok: true, action: decision.action, reason: decision.reason || null };
    },

    async cycle_close(req) {
      const existing = new Set(db.cycles.map((c) => c.cycle_id));
      let closed = 0;
      for (const w of req.cycles || []) {
        const id = `${w.account_id}|${w.period_key}`;
        if (existing.has(id)) continue;
        const s = Date.parse(w.start);
        const e = Date.parse(w.end);
        let spend = 0;
        let count = 0;
        for (const t of db.txns) {
          if (t.account_id !== w.account_id || t.status === 'declined' || t.status === 'deleted' || t.amount_paise == null || t.amount_paise === '') continue;
          const ts = Date.parse(t.txn_ts);
          if (ts >= s && ts < e) {
            spend += Number(t.amount_paise);
            count++;
          }
        }
        db.cycles.push({ cycle_id: id, account_id: w.account_id, period_key: w.period_key, start: w.start, end: w.end, spend_paise: spend, txn_count: count, closed_at: nowIso() });
        closed++;
      }
      if (closed) await save();
      return { ok: true, closed };
    },

    async config(req) {
      const p = req.patch || {};
      if (p.haircuts) {
        const h = {};
        for (const [k, v] of Object.entries(p.haircuts)) if (/^[a-z_]{2,20}$/.test(k) && Number(v) >= 0 && Number(v) <= 1.5) h[k] = Number(v);
        db.config.haircuts = h;
      }
      if (p.active_gates) db.config.active_gates = [].concat(p.active_gates).map(String).slice(0, 3);
      if (p.gate_values) {
        const g = {};
        for (const [id, v] of Object.entries(p.gate_values)) if (/^[a-z0-9_]{2,40}$/.test(id) && Math.round(Number(v)) >= 0) g[id] = Math.round(Number(v));
        db.config.gate_values = g;
      }
      await save();
      return { ok: true };
    },

    async profile(req) {
      const v = core.validateProfile(req.profile);
      if (!v.ok) return v;
      db.profile = clone(v.profile);
      core.setCardMap(core.cardMapFromProfile(db.profile));
      // A card added again (maybe as another type): its earlier alerts follow it.
      const map = core.cardMapFromProfile(db.profile);
      for (const t of db.txns) {
        if (db.profile.accounts[t.account_id] || !t.card_last4) continue;
        const id = (map[bankOfId(t.account_id)] || {})[t.card_last4];
        if (id) t.account_id = id;
      }
      await save();
      return { ok: true, profile: clone(db.profile), profileSource: 'sheet' };
    },
  };

  return {
    /** Same contract as POST {action, ...} to the Apps Script backend. */
    async handle(action, req = {}) {
      await load();
      const fn = actions[action];
      if (!fn) return { ok: false, error: 'unknown_action' };
      return fn(req);
    },
    /** The whole ledger (for the Drive backup). */
    async snapshot() {
      return clone(await load());
    },
    /** Replace the ledger with a backup (first sign-in on a new phone). */
    async restore(backup) {
      if (!backup || !Array.isArray(backup.txns) || !backup.config) throw new Error('Not a CardBrain backup');
      db = { ...emptyDb(now()), ...clone(backup) };
      await store.save(db);
      await load();
    },
    isEmpty: async () => {
      const d = await load();
      return !d.txns.length && !Object.keys(d.profile.accounts || {}).length;
    },
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
