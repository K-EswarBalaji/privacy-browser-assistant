// The only place data leaves the device. Everything passed in here must already be sanitised.

export async function health(serverUrl) {
  try {
    // The server answers within ~1 s even while the model works; 5 s leaves room for a busy CPU.
    const r = await fetch(`${serverUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return { online: false };
    return { online: true, ...(await r.json()) };
  } catch {
    return { online: false };
  }
}

// Slightly longer than the server's own model timeout (360 s), so the server reports a clear error first.
export async function requestNextAction(serverUrl, payload, { signal, timeoutMs = 390_000 } = {}) {
  const t0 = performance.now();
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (signal) signals.push(signal);
  const r = await fetch(`${serverUrl}/v1/next-action`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.any(signals),
  });
  if (!r.ok) throw new Error(`server ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const data = await r.json();
  return { data, roundTripMs: performance.now() - t0 };
}
