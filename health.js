// Post-backfill health check and redaction helpers. Pure functions: callers pass `now`.
import { accountById, normCategory, toMs, inboxItems } from './engine.js';

export const EXPECTED_BACKEND = '2026-12-07.4';
const DAY = 86400000;
const KNOWN_CHANNELS = new Set(['online', 'pos', 'upi_supermoney', 'upi_other', 'upi_unknown', 'atm']);

/**
 * Hide personal values in a bank alert so it can be shared for parser fixes: every digit becomes "#"
 * (keeps the number shapes a regex needs) and the name part of e-mail addresses / UPI IDs is masked.
 */
export function redactAlert(text) {
  return String(text || '')
    .replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g, '***@$1')
    .replace(/\d/g, '#');
}

/**
 * Checks worth running after a backfill. Returns { items: [{ level: 'ok'|'info'|'warn'|'bad', title, detail }], cards: [...] }.
 * Works on the merged state the app keeps (server state + local logs).
 */
export function healthReport(state, rules, { now = Date.now(), connected = true, demo = false } = {}) {
  const n = toMs(now);
  const items = [];
  const add = (level, title, detail = '') => items.push({ level, title, detail });
  const txns = (state?.txns || []).filter((t) => t && t.status !== 'deleted');

  // Backend
  if (demo) add('info', 'Demo mode', 'These checks are running on sample data.');
  else if (!connected) add('bad', 'Not connected', 'Settings → Sign in with Google.');
  else {
    if (!state?.serverTime) add('warn', 'No sync yet', 'Tap Force sync now.');
    if (!state?.profile) add('bad', 'Card details not loaded', 'The backend is an older Code.gs. Wait for the automatic backend update, then tap Force sync now.');
    else if (!Object.keys(state.profile.accounts || {}).length) add('bad', 'No cards added yet', 'Settings → My cards → Find my cards (or add each card, then tap Backfill 120 days).');
    else add('ok', 'Card details loaded from your backend');
    if (state?.serverTime && state?.backendVersion !== EXPECTED_BACKEND)
      add('warn', 'Backend is out of date', `Backend ${state?.backendVersion || 'unknown'}; this app expects ${EXPECTED_BACKEND}. Paste the latest Code.gs and deploy a new version.`);
    if (state?.lastIngestAt) {
      const mins = Math.round((n - toMs(state.lastIngestAt)) / 60000);
      if (mins > 30 && state?.mode === 'google') add('info', `Gmail last checked ${mins} min ago`, 'This phone reads Gmail while CardBrain is open. Tap the sync button at the top to check now.');
      else if (mins > 30) add('warn', `Gmail last checked ${mins} min ago`, 'The ingest trigger may have stopped. Check Triggers in Apps Script.');
      else add('ok', `Gmail checked ${mins} min ago`);
    } else if (state?.serverTime) add('warn', 'Gmail has not been checked yet', 'Run Backfill 120 days.');
  }

  // Parsing
  const ib = inboxItems(state || {}, rules, { now: n });
  if (ib.unparsedCount) add('warn', `${ib.unparsedCount} alert email(s) not understood`, 'Open Inbox > Unparsed and copy them (redacted) so the parser can be fixed.');
  else if (txns.length) add('ok', 'Every alert email was understood');

  const unknownAcct = txns.filter((t) => !accountById(rules, t.account_id));
  if (unknownAcct.length) add('bad', `${unknownAcct.length} row(s) for unknown cards`, [...new Set(unknownAcct.map((t) => t.account_id))].join(', '));

  const catCount = {};
  for (const t of txns) {
    const c = normCategory(t.category);
    if (!rules.categories.includes(c)) catCount[c] = (catCount[c] || 0) + 1;
  }
  const badCats = Object.entries(catCount).sort((a, b) => b[1] - a[1]);
  if (badCats.length)
    add('warn', `${badCats.length} category name(s) the card rules don't know`, `${badCats.slice(0, 6).map(([c, k]) => `${c} (${k})`).join(', ')}. Rename them in MerchantRules to one of: ${rules.categories.join(', ')}.`);
  else if (txns.length) add('ok', 'All categories match the card rules');

  const badCh = [...new Set(txns.map((t) => t.channel).filter((c) => c && !KNOWN_CHANNELS.has(c)))];
  if (badCh.length) add('warn', 'Unknown payment channels', badCh.join(', '));

  const fx = txns.filter((t) => t.amount_paise === '' || t.amount_paise == null).length;
  if (fx) add('info', `${fx} foreign-currency row(s) without an INR amount`, 'They are listed but not counted toward caps until the INR amount is known.');
  if (ib.untaggedCurrent.length) add('info', `${ib.untaggedCurrent.length} super.money payment(s) this cycle to tag`, 'Tag them in Inbox so the 3%/1% unlock meter is accurate.');
  if (ib.untaggedOlder.length) add('info', `${ib.untaggedOlder.length} older super.money payment(s) untagged`, "They're from past statement cycles and don't affect the meter. Inbox has a tag-all button.");
  if (ib.stale.length) add('info', `${ib.stale.length} manual log(s) waiting over 24 h`, 'Confirm or decline them in Inbox.');

  // Per card: did alerts arrive?
  const cards = rules.accounts.map((a) => {
    const rows = txns.filter((t) => t.account_id === a.id && t.source !== 'manual');
    const last = rows.reduce((m, t) => Math.max(m, toMs(t.txn_ts)), 0);
    return {
      id: a.id,
      short: a.short,
      bank: a.bank,
      type: a.type,
      alerts120: rows.filter((t) => n - toMs(t.txn_ts) <= 120 * DAY).length,
      alerts30: rows.filter((t) => n - toMs(t.txn_ts) <= 30 * DAY).length,
      lastAlert: last ? new Date(last).toISOString() : null,
      availKnown: rows.some((t) => t.avail_limit_paise !== '' && t.avail_limit_paise != null),
    };
  });
  const silent = cards.filter((c) => c.alerts120 === 0 && c.type === 'credit');
  if (txns.length && silent.length)
    add('warn', `No alerts found in 120 days for ${silent.length} card(s)`, `${silent.map((c) => c.short).join(', ')}. Either unused, or that bank's alert format isn't recognised (check Unparsed).`);

  return { items, cards };
}

/**
 * Group unparsed alerts by sender + subject + reason and build one redacted text block to share.
 * Each group shows how many e-mails it covers and up to perGroup redacted examples.
 */
export function groupUnparsed(list, { perGroup = 3, total } = {}) {
  const groups = new Map();
  for (const u of list || []) {
    const subject = String(u.subject || '').replace(/\d/g, '#');
    const key = `${String(u.from || '').toLowerCase()}|${subject}|${u.reason || ''}`;
    if (!groups.has(key)) groups.set(key, { from: u.from || '', subject, reason: u.reason || '', items: [] });
    groups.get(key).items.push(u);
  }
  const sorted = [...groups.values()].sort((a, b) => b.items.length - a.items.length);
  const lines = [`CardBrain unparsed alerts: ${(list || []).length}${total && total > (list || []).length ? ` of ${total}` : ''} e-mails in ${sorted.length} group(s). Digits shown as #.`];
  sorted.forEach((g, i) => {
    lines.push('', `=== Group ${i + 1}: ${g.items.length} e-mail(s) ===`, `From: ${redactAlert(g.from)}`, `Subject: ${g.subject}`, `Reason: ${g.reason}`);
    const seen = new Set();
    let shown = 0;
    for (const u of g.items) {
      const body = redactAlert(u.snippet);
      if (seen.has(body) || shown >= perGroup) continue;
      seen.add(body);
      shown += 1;
      lines.push(`--- example ${shown} ---`, body);
    }
  });
  return { text: lines.join('\n'), groups: sorted.length };
}

/** A shareable plain-text report: counts and names only, no amounts, card numbers or merchants. */
export function reportText(report, { appVersion = '', backendVersion = '' } = {}) {
  const lines = [`CardBrain health check${appVersion ? ` (rules ${appVersion}, backend ${backendVersion || '?'})` : ''}`];
  for (const i of report.items) lines.push(`[${i.level.toUpperCase()}] ${i.title}${i.detail ? ` — ${i.detail}` : ''}`);
  lines.push('', 'Alerts per card (30d / 120d, limit known):');
  for (const c of report.cards) lines.push(`- ${c.id}: ${c.alerts30} / ${c.alerts120}${c.availKnown ? ', limit yes' : ', limit no'}`);
  return lines.join('\n');
}
