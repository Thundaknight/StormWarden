import dns from 'dns/promises';
import net from 'net';

export const MAX_SOURCE_BYTES = 256 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

export interface SourceUrls {
  /** What we download (raw file). */
  fetchUrl: string;
  /** What people click (github.com/…/blob/…); base for relative links. */
  viewUrl: string;
}

/**
 * Accepts a github.com blob/raw link or a raw.githubusercontent.com link (or any other public
 * https URL) and works out the raw download URL and the human-facing URL.
 */
export function resolveSourceUrl(input: string): SourceUrls {
  let u: URL;
  try { u = new URL(input.trim()); } catch { throw new Error('That is not a valid URL.'); }
  if (u.protocol !== 'https:') throw new Error('Only https:// links are allowed.');
  if (u.username || u.password) throw new Error('Links with credentials are not allowed (private sources need a manual panel).');
  u.hash = '';
  const parts = u.pathname.split('/').filter(Boolean);

  if (u.hostname === 'github.com' || u.hostname === 'www.github.com') {
    // /owner/repo/blob/ref/path…  or  /owner/repo/raw/ref/path…
    if (parts.length >= 5 && (parts[2] === 'blob' || parts[2] === 'raw')) {
      const [owner, repo, , ...rest] = parts;
      return {
        fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${rest.join('/')}`,
        viewUrl: `https://github.com/${owner}/${repo}/blob/${rest.join('/')}`,
      };
    }
    throw new Error('Link to the file itself: https://github.com/<owner>/<repo>/blob/<branch>/<file>.md');
  }
  if (u.hostname === 'raw.githubusercontent.com' && parts.length >= 4) {
    const [owner, repo, ...rest] = parts;
    return { fetchUrl: u.toString(), viewUrl: `https://github.com/${owner}/${repo}/blob/${rest.join('/')}` };
  }
  return { fetchUrl: u.toString(), viewUrl: u.toString() };
}

function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

/** Panels are for public files: refuse anything that resolves to the LAN or localhost. */
async function assertPublicHost(hostname: string): Promise<void> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => {
    throw new Error(`Could not resolve ${host}.`);
  });
  if (addrs.some((a) => isPrivateAddress(a.address))) {
    throw new Error(`${host} is a local/private address. Panels only fetch public files; use a manual panel instead.`);
  }
}

export type FetchResult =
  | { status: 'ok'; text: string; etag: string }
  | { status: 'unchanged' };

/**
 * Downloads a markdown file. Sends If-None-Match so an unchanged file is a cheap 304.
 * Caps: https only, public hosts only, 3 redirects, 10s, 256 KB, text only.
 */
export async function fetchSource(fetchUrl: string, etag = ''): Promise<FetchResult> {
  let url = fetchUrl;
  for (let hop = 0; ; hop++) {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new Error('Redirected to a non-https URL.');
    await assertPublicHost(u.hostname);

    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': 'StormWarden-panels', Accept: 'text/markdown, text/plain;q=0.9, */*;q=0.1', ...(etag ? { 'If-None-Match': etag } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err: any) => {
      throw new Error(err?.name === 'TimeoutError' ? 'Timed out after 10s.' : `Fetch failed: ${err?.cause?.code || err?.message || err}`);
    });

    if (res.status >= 300 && res.status < 400 && res.status !== 304) {
      const loc = res.headers.get('location');
      if (!loc || hop >= MAX_REDIRECTS) throw new Error('Too many redirects.');
      url = new URL(loc, url).toString();
      continue;
    }
    if (res.status === 304) return { status: 'unchanged' };
    if (res.status === 404) throw new Error('404 Not Found — check the link, and that the repo is public.');
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());

    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type.includes('text/html')) {
      throw new Error('That link returns a web page, not a markdown file. Use the file\'s github.com/…/blob/… or Raw link.');
    }
    if (type && !type.startsWith('text/') && !type.includes('markdown') && !type.includes('octet-stream')) {
      throw new Error(`Not a text file (${type}).`);
    }
    const len = parseInt(res.headers.get('content-length') || '0', 10);
    if (len > MAX_SOURCE_BYTES) throw new Error(`File is too big (${Math.round(len / 1024)} KB, max ${MAX_SOURCE_BYTES / 1024} KB).`);

    const reader = res.body?.getReader();
    if (!reader) throw new Error('Empty response.');
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_SOURCE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error(`File is too big (max ${MAX_SOURCE_BYTES / 1024} KB).`);
      }
      chunks.push(value);
    }
    const text = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
    if (text.includes('\u0000')) throw new Error('That looks like a binary file, not markdown.');
    return { status: 'ok', text, etag: res.headers.get('etag') || '' };
  }
}
