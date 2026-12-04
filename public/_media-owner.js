export const OWNER_SITE = 'https://watermark-toolkit.pages.dev';
export const OWNER_ORIGIN_HOST = 'watermark-origin.31-77-97-14.sslip.io';
const OWNER_VERIFIER = 'd624be03af5e0a165225c37ad5af331deaa25d777e11e8157ebb9d346fe1628b';
const COOKIE = '__Host-wmt_media';
const HEX = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const safeHeaders = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Watermark-Toolkit-Worker': '1'
};

async function digest(prefix, key) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(`${prefix}${key}`));
  return Array.from(new Uint8Array(bytes), (v) => v.toString(16).padStart(2, '0')).join('');
}

async function validKey(key) {
  if (!HEX.test(key || '')) return false;
  const hash = await digest('watermark-owner-v1:', key);
  let different = 0;
  for (let i = 0; i < hash.length; i++) different |= hash.charCodeAt(i) ^ OWNER_VERIFIER.charCodeAt(i);
  return different === 0;
}

function cookieKey(request) {
  const matches = (request.headers.get('Cookie') || '').split(';').map((field) => field.trim())
    .filter((field) => field.startsWith(`${COOKIE}=`));
  return matches.length === 1 ? matches[0].slice(COOKIE.length + 1) : null;
}

export async function ownerHeaders(request) {
  const key = cookieKey(request);
  if (!await validKey(key)) return null;
  return new Headers({ 'X-Media-Origin-Token': await digest('watermark-origin-v1:', key) });
}

export async function ownerSession(request, url) {
  const headers = new Headers(safeHeaders);
  if (url.origin !== OWNER_SITE || url.search) return new Response(null, { status: 404, headers });
  if (request.method !== 'POST' && request.method !== 'GET') {
    headers.set('Allow', 'GET, POST');
    return new Response(null, { status: 405, headers });
  }
  const activating = request.method === 'POST';
  const origin = request.headers.get('Origin');
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (((activating || origin !== null) && origin !== OWNER_SITE) || (fetchSite !== null && fetchSite !== 'same-origin')) {
    return new Response(null, { status: 403, headers });
  }
  const key = activating ? request.headers.get('X-Media-Key') : cookieKey(request);
  if (!await validKey(key)) return new Response(null, { status: 401, headers });
  if (activating) headers.set('Set-Cookie', `${COOKIE}=${key}; Path=/; Max-Age=28800; HttpOnly; Secure; SameSite=Strict`);
  return new Response(null, { status: 204, headers });
}
