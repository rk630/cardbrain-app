// Google sign-in (Google Identity Services token flow), Gmail read and Drive app-folder backup, straight from the
// phone. Access tokens last about an hour and stay on this device; there is no server and no refresh token.
// The OAuth Client ID is public by design (it identifies the app, it is not a secret).

export const CLIENT_ID = '228702791133-9verq36trq2qpuaieu3oehtfv1ccoki1.apps.googleusercontent.com';
export const SCOPES = ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/drive.appdata'];
const TOKEN_KEY = 'cb.gtoken';
const GIS_SRC = 'https://accounts.google.com/gsi/client';

let gisPromise = null;
function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return (gisPromise ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = GIS_SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      gisPromise = null;
      reject(new Error('Could not load Google sign-in. Check your connection.'));
    };
    document.head.appendChild(s);
  }));
}

/** A still-valid access token saved on this device, or null. */
export function savedToken() {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    return t && t.exp > Date.now() + 60000 ? t.token : null;
  } catch {
    return null;
  }
}

export function forgetToken() {
  const t = savedToken();
  localStorage.removeItem(TOKEN_KEY);
  return t;
}

/**
 * Get an access token. Must run from a tap (it may open Google's sign-in window).
 * `consent: true` forces the permission screen (first sign-in).
 */
export async function signIn({ consent = false } = {}) {
  await loadGis();
  return new Promise((resolve, reject) => {
    const client = window.google.accounts.oauth2.initTokenClient({
      client_id: CLIENT_ID,
      scope: SCOPES.join(' '),
      prompt: consent ? 'consent' : '',
      callback: (r) => {
        if (r.error) return reject(new Error(r.error_description || r.error));
        const missing = SCOPES.filter((s) => !window.google.accounts.oauth2.hasGrantedAllScopes(r, s));
        if (missing.length) {
          return reject(new Error(missing.some((s) => s.includes('gmail')) ? 'Please tick "Read your Gmail" so CardBrain can see your bank alerts.' : 'Please tick every box on the Google permission screen.'));
        }
        localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp: Date.now() + (Number(r.expires_in) || 3600) * 1000 }));
        resolve(r.access_token);
      },
      error_callback: (e) => reject(new Error(e?.type === 'popup_closed' ? 'Sign-in window closed' : e?.message || 'Sign-in failed')),
    });
    client.requestAccessToken();
  });
}

export async function signOut() {
  const t = forgetToken();
  if (t && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(t, () => {});
}

class AuthError extends Error {}
export const isAuthError = (e) => e instanceof AuthError;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Authorized fetch. Rate limits (429, 403 rateLimitExceeded) and server hiccups are retried with backoff. */
async function gfetch(url, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    const token = savedToken();
    if (!token) throw new AuthError('google_signin_needed');
    const r = await fetch(url, { ...opts, headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
    if (r.status === 401) {
      forgetToken();
      throw new AuthError('google_signin_needed');
    }
    if (r.ok) return r;
    const j = await r.json().catch(() => ({}));
    const reason = j.error?.errors?.[0]?.reason || j.error?.status || '';
    const limited = r.status === 429 || (r.status === 403 && /rate|quota|limit/i.test(`${reason} ${j.error?.message || ''}`));
    if ((limited || r.status >= 500) && attempt < 6) {
      const wait = Number(r.headers.get('Retry-After')) * 1000 || Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 500;
      await sleep(wait);
      continue;
    }
    if (limited) throw new Error('Google is limiting how fast CardBrain can read Gmail. Wait a minute and tap again: it continues where it stopped.');
    throw new Error(`Google ${r.status}: ${j.error?.message || r.statusText}`);
  }
}

// ---------------------------------------------------------------- Gmail

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';

function b64urlToText(data) {
  if (!data) return '';
  const bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8').decode(bytes);
}

/** text/plain and text/html bodies of a Gmail API message payload. */
export function bodiesOf(payload) {
  const out = { plain: '', html: '' };
  const walk = (p) => {
    if (!p) return;
    if (p.mimeType === 'text/plain' && p.body?.data && !out.plain) out.plain = b64urlToText(p.body.data);
    else if (p.mimeType === 'text/html' && p.body?.data && !out.html) out.html = b64urlToText(p.body.data);
    (p.parts || []).forEach(walk);
  };
  walk(payload);
  return out;
}

export const gmail = {
  async list(q, pageToken) {
    const u = new URL(GMAIL);
    u.searchParams.set('q', q);
    u.searchParams.set('maxResults', '100');
    if (pageToken) u.searchParams.set('pageToken', pageToken);
    const j = await (await gfetch(u)).json();
    return { ids: (j.messages || []).map((m) => m.id), next: j.nextPageToken || null };
  },
  async get(id) {
    let r;
    try {
      r = await gfetch(`${GMAIL}/${encodeURIComponent(id)}?format=full`);
    } catch (e) {
      if (/Google 404/.test(e.message)) return null; // deleted from Gmail since
      throw e;
    }
    const j = await r.json();
    const h = Object.fromEntries((j.payload?.headers || []).map((x) => [x.name.toLowerCase(), x.value]));
    const { plain, html } = bodiesOf(j.payload);
    return { id: j.id, from: h.from || '', subject: h.subject || '', plain, html, receivedAt: new Date(Number(j.internalDate)).toISOString() };
  },
};

// ---------------------------------------------------------------- Drive backup (hidden app folder in the user's own Drive)

const BACKUP_NAME = 'cardbrain-backup.json';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

async function backupFileId() {
  const u = new URL(DRIVE);
  u.searchParams.set('spaces', 'appDataFolder');
  u.searchParams.set('q', `name='${BACKUP_NAME}'`);
  u.searchParams.set('fields', 'files(id,modifiedTime)');
  const j = await (await gfetch(u)).json();
  return j.files?.[0]?.id || null;
}

export const drive = {
  async load() {
    const id = await backupFileId();
    if (!id) return null;
    return (await gfetch(`${DRIVE}/${id}?alt=media`)).json();
  },
  async save(obj) {
    const body = JSON.stringify(obj);
    const id = await backupFileId();
    if (id) {
      await gfetch(`${UPLOAD}/${id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
      return;
    }
    const boundary = `cb${Math.random().toString(36).slice(2)}`;
    const meta = JSON.stringify({ name: BACKUP_NAME, parents: ['appDataFolder'] });
    const multipart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--`;
    await gfetch(`${UPLOAD}?uploadType=multipart`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body: multipart });
  },
};
