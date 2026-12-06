// Private map from placeholder tokens like {EMAIL_1} to real values.
// Lives only in side-panel memory for one task run. Never serialised, never sent.
const TOKEN_RE = /\{([A-Z]+)_(\d+)\}/g;

function normalize(kind, value) {
  const v = String(value).trim();
  if (kind === 'EMAIL') return v.toLowerCase();
  if (kind === 'PHONE') return v.replace(/\D/g, '').slice(-10);
  return v;
}

export class PlaceholderMap {
  #byKey = new Map();
  #byToken = new Map();
  #counts = {};

  tokenFor(kind, value) {
    const key = `${kind}\u0000${normalize(kind, value)}`;
    const existing = this.#byKey.get(key);
    if (existing) return existing;
    const n = (this.#counts[kind] || 0) + 1;
    this.#counts[kind] = n;
    const token = `{${kind}_${n}}`;
    this.#byKey.set(key, token);
    this.#byToken.set(token, { kind, value: String(value) });
    return token;
  }

  has(token) { return this.#byToken.has(token); }
  kindOf(token) { return this.#byToken.get(token)?.kind ?? null; }

  tokensIn(text) { return [...String(text).matchAll(TOKEN_RE)].map((m) => m[0]); }
  unknownTokens(text) { return this.tokensIn(text).filter((t) => !this.#byToken.has(t)); }

  /** Replace placeholders with real values. Call only at the moment of typing. */
  resolve(text) {
    return String(text).replace(TOKEN_RE, (t) => this.#byToken.get(t)?.value ?? t);
  }
}
