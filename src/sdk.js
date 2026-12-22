const SPECIFIER = /\b(?:from|import)\s*\(?\s*(["'])(\.{0,2}\/[^"'\s]+\.m?js)\1/g;

export function stamped(url, version) {
  const out = new URL(url);
  out.searchParams.set('v', version);
  return out.href;
}

export async function scopesOf(entry, version, fetcher = globalThis.fetch) {
  const folder = new URL('.', entry).href;
  const seen = new Set();
  const scopes = {};
  async function visit(url) {
    if (seen.has(url)) return;
    seen.add(url);
    const response = await fetcher(stamped(url, version)).catch(() => null);
    if (!response?.ok) return;
    const found = [...(await response.text()).matchAll(SPECIFIER)]
      .map(([, , specifier]) => new URL(specifier, url).href)
      .filter((to) => to.startsWith(folder));
    if (!found.length) return;
    scopes[stamped(url, version)] = Object.fromEntries(
      found.map((to) => [to, stamped(to, version)])
    );
    await Promise.all(found.map(visit));
  }
  await visit(String(entry));
  return scopes;
}

export async function loadSdk(entry, version, { load, doc = globalThis.document, fetcher }) {
  const map = doc.createElement('script');
  map.type = 'importmap';
  map.textContent = JSON.stringify({ scopes: await scopesOf(entry, version, fetcher) });
  doc.head.append(map);
  map.remove();
  return load(stamped(entry, version));
}
