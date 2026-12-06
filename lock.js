// App lock: optional PIN (PBKDF2-hashed, stored on this device) with fingerprint/face unlock via WebAuthn
// where the device supports it. This is a privacy screen for the app, not encryption: the ledger cached on
// the device is not encrypted, and clearing site data removes the lock along with the data.

const KEY = 'cb.lock';
const ITERATIONS = 150000;
const MAX_TRIES = 5;
const LOCKOUT_MS = 30000;

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function hashPin(pin, saltB64, iterations = ITERATIONS) {
  const subtle = globalThis.crypto.subtle;
  const key = await subtle.importKey('raw', new TextEncoder().encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations }, key, 256);
  return b64(bits);
}

export const validPin = (pin) => /^\d{4,6}$/.test(String(pin));

export function readLock(storage = globalThis.localStorage) {
  try {
    return JSON.parse(storage.getItem(KEY) || 'null');
  } catch {
    return null;
  }
}

function writeLock(lock, storage = globalThis.localStorage) {
  if (lock) storage.setItem(KEY, JSON.stringify(lock));
  else storage.removeItem(KEY);
}

export async function setPin(pin, { afterMin = 1 } = {}, storage = globalThis.localStorage) {
  if (!validPin(pin)) throw new Error('PIN must be 4 to 6 digits');
  const salt = b64(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const prev = readLock(storage);
  writeLock({ salt, hash: await hashPin(pin, salt), iterations: ITERATIONS, len: String(pin).length, afterMin, bio: prev?.bio || null, tries: 0, until: 0 }, storage);
}

/** Checks a PIN, counting failures; after 5 wrong tries further attempts wait 30 s. */
export async function checkPin(pin, now = Date.now(), storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (!lock) return { ok: true };
  if (lock.until && now < lock.until) return { ok: false, waitMs: lock.until - now };
  const ok = (await hashPin(pin, lock.salt, lock.iterations || ITERATIONS)) === lock.hash;
  lock.tries = ok ? 0 : (lock.tries || 0) + 1;
  lock.until = !ok && lock.tries >= MAX_TRIES ? now + LOCKOUT_MS : 0;
  if (lock.until) lock.tries = 0;
  writeLock(lock, storage);
  return ok ? { ok: true } : { ok: false, triesLeft: lock.until ? 0 : MAX_TRIES - lock.tries, waitMs: lock.until ? LOCKOUT_MS : 0 };
}

export async function removePin(pin, storage = globalThis.localStorage) {
  const r = await checkPin(pin, Date.now(), storage);
  if (r.ok) writeLock(null, storage);
  return r.ok;
}

export function setRelockAfter(afterMin, storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (lock) writeLock({ ...lock, afterMin }, storage);
}

/** Should the app lock when it comes back after being hidden for `hiddenMs`? */
export function shouldRelock(hiddenMs, storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (!lock) return false;
  return hiddenMs >= (lock.afterMin ?? 1) * 60000;
}

// ---------------------------------------------------------------- biometrics (WebAuthn, local check only)

export async function biometricAvailable() {
  try {
    return !!(window.PublicKeyCredential && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()));
  } catch {
    return false;
  }
}

export async function enrollBiometric(storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (!lock) throw new Error('Set a PIN first');
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { name: 'CardBrain', id: location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'cardbrain', displayName: 'CardBrain' },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      timeout: 60000,
    },
  });
  writeLock({ ...lock, bio: b64(cred.rawId) }, storage);
}

export function disableBiometric(storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (lock) writeLock({ ...lock, bio: null }, storage);
}

export async function unlockWithBiometric(storage = globalThis.localStorage) {
  const lock = readLock(storage);
  if (!lock?.bio) return false;
  try {
    const got = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: unb64(lock.bio) }],
        userVerification: 'required',
        timeout: 60000,
      },
    });
    return !!got;
  } catch {
    return false;
  }
}
