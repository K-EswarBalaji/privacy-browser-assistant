// Encryption at rest for the user's sensitive data: profile (name, email, phone, password), the
// "About me" text and the resume. Uses only the browser's Web Crypto API:
//   key  = PBKDF2-HMAC-SHA256(passphrase, random 16-byte salt, 600,000 iterations) -> AES-256-GCM key
//   data = AES-GCM(key, random 12-byte IV, JSON) ; GCM's tag detects a wrong passphrase or tampering.
// While unlocked, the side panel holds the key (and its 32 raw bytes, needed to set a quick-unlock PIN) in
// memory only; Lock or closing the panel forgets them. The passphrase itself is never stored.

const VERSION = 1;
const ITERATIONS = 600_000; // OWASP 2023 recommendation for PBKDF2-HMAC-SHA256
const AAD = new TextEncoder().encode('pba-vault-v1'); // binds the ciphertext to this purpose and format
export const MIN_PASSPHRASE = 8;

export class WrongPassphraseError extends Error {
  constructor() { super('Wrong passphrase.'); this.name = 'WrongPassphraseError'; }
}

export function toBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function fromBase64(str) {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

/** PBKDF2-HMAC-SHA256 -> 32 raw key bytes (identical to deriveKey with AES-256, so old vaults still open). */
async function deriveRaw(secret, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, 256));
}

/** AES-256-GCM key, non-extractable: the CryptoKey itself can never be read back out. */
export function importAesKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** Encrypts data with an existing key. A fresh IV every time: never reuse an IV with the same key. */
export async function seal(key, salt, iterations, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(data));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, plain));
  return { v: VERSION, kdf: 'PBKDF2-SHA256', iterations, salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(ct) };
}

/** New vault from a passphrase. Returns the stored record and the in-memory key. */
export async function createVault(passphrase, data, iterations = ITERATIONS) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const raw = await deriveRaw(passphrase, salt, iterations);
  const key = await importAesKey(raw);
  return { record: await seal(key, salt, iterations, data), key, raw };
}

/** Opens a stored record. Throws WrongPassphraseError if the passphrase is wrong or the data was altered. */
export async function openVault(record, passphrase) {
  if (!record || record.v !== VERSION) throw new Error('Unknown vault format.');
  return openVaultWithRawKey(record, await deriveRaw(passphrase, fromBase64(record.salt), record.iterations));
}

/** Opens a record with the 32 raw key bytes (from the passphrase, or unwrapped with the quick-unlock PIN). */
export async function openVaultWithRawKey(record, raw) {
  if (!record || record.v !== VERSION) throw new Error('Unknown vault format.');
  const key = await importAesKey(raw);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(record.iv), additionalData: AAD }, key, fromBase64(record.ct));
  } catch {
    throw new WrongPassphraseError();
  }
  return { data: JSON.parse(new TextDecoder().decode(plain)), key, raw, salt: fromBase64(record.salt), iterations: record.iterations };
}

// ---------------------------------------------------------------- quick-unlock PIN
// A 4-6 digit PIN is far too weak to protect data on disk: whoever copies the file can try all 10,000 PINs
// offline in minutes. So the PIN never protects anything on disk. After a full passphrase unlock, the vault
// key is wrapped with the PIN and kept in chrome.storage.session, which Chrome holds IN MEMORY ONLY and clears
// when the browser closes. An attacker therefore cannot copy it to guess offline, and the extension's own
// try counter (5 attempts, then the wrapped key is deleted) is the only way to guess.
export const PIN_MAX_TRIES = 5;
const PIN_ITERATIONS = 100_000; // offline guessing is impossible here; this only slows scripted retries
const PIN_AAD = new TextEncoder().encode('pba-pin-v1');

export function isValidPin(pin) {
  return /^\d{4,6}$/.test(pin);
}

/** Wraps the raw vault key with a PIN. Returns a record for chrome.storage.session (never local storage). */
export async function wrapKeyWithPin(pin, raw) {
  if (!isValidPin(pin)) throw new Error('The PIN must be 4 to 6 digits.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const pinKey = await importAesKey(await deriveRaw(pin, salt, PIN_ITERATIONS));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: PIN_AAD }, pinKey, raw));
  return { salt: toBase64(salt), iv: toBase64(iv), ct: toBase64(ct), triesLeft: PIN_MAX_TRIES };
}

/** Returns the raw vault key, or throws WrongPassphraseError. The caller counts the tries. */
export async function unwrapKeyWithPin(pin, wrap) {
  const pinKey = await importAesKey(await deriveRaw(pin, fromBase64(wrap.salt), PIN_ITERATIONS));
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(wrap.iv), additionalData: PIN_AAD }, pinKey, fromBase64(wrap.ct)));
  } catch {
    throw new WrongPassphraseError();
  }
}
