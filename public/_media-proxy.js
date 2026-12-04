import { OWNER_ORIGIN_HOST, OWNER_SITE, ownerHeaders } from './_media-owner.js';

const PROCESS = '/api/process';
const JOB = /^\/api\/process\/[0-9a-f]{32}$/;
const LIMIT = 48 * 1024 * 1024 + 16 * 1024;
const HEX = /^[a-f0-9]{64}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TEAM = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm']);
const ERRORS = new Set([400, 404, 408, 413, 415, 422, 429, 503]);
const SAFE_HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Watermark-Toolkit-Worker': '1'
};
let keyCache;

function error(status, message) {
  return Response.json({ error: message }, { status, headers: SAFE_HEADERS });
}

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

async function accessSubject(token, issuer, audience) {
  if (!token || token.length > 8192 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return null;
  const [encodedHeader, encodedPayload, signature] = token.split('.');
  const header = JSON.parse(new TextDecoder().decode(decode(encodedHeader)));
  const claims = JSON.parse(new TextDecoder().decode(decode(encodedPayload)));
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || claims.iss !== issuer || claims.type !== 'app' ||
      !Array.isArray(claims.aud) || !claims.aud.includes(audience) ||
      !Number.isSafeInteger(claims.exp) || claims.exp <= now || !Number.isSafeInteger(claims.iat) || claims.iat > now + 30 ||
      (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > now)) ||
      typeof claims.sub !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(claims.sub)) return null;
  if (keyCache?.issuer !== issuer || keyCache.expires <= now) {
    const response = await fetch(`${issuer}/cdn-cgi/access/certs`, {
      redirect: 'error', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json' }
    });
    if (!response.ok) return null;
    const { keys } = await response.json();
    if (!Array.isArray(keys)) return null;
    keyCache = { issuer, keys, expires: now + 300 };
  }
  const jwk = keyCache.keys.find((key) => key?.kid === header.kid && key.kty === 'RSA');
  if (!jwk) return null;
  const alg = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const key = await crypto.subtle.importKey('jwk', jwk, alg, false, ['verify']);
  const valid = await crypto.subtle.verify(alg, key, decode(signature), new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`));
  return valid ? claims.sub : null;
}

function proxyResponse(upstream, path, upload) {
  const type = upstream.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  const location = upstream.headers.get('Location');
  const accepted = upstream.status === 202 && type === 'application/json' && JOB.test(location || '') && (upload || location === path);
  const media = !upload && upstream.status === 200 && MEDIA.has(type) && location === null;
  const expectedError = ERRORS.has(upstream.status) && type === 'application/json' && location === null;
  if (!(accepted || media || expectedError)) {
    upstream.body?.cancel().catch(() => {});
    return error(502, 'Media backend unavailable');
  }
  const headers = new Headers(SAFE_HEADERS);
  headers.set('Content-Type', type);
  if (accepted) headers.set('Location', location);
  const retry = upstream.headers.get('Retry-After');
  if ((accepted || upstream.status === 429) && /^[1-9]\d?$/.test(retry || '')) headers.set('Retry-After', retry);
  if (media) {
    headers.set('Content-Disposition', 'attachment');
    for (const name of ['X-Watermark-Status', 'X-SynthID-Status', 'X-SynthID-Method']) {
      const value = upstream.headers.get(name);
      if (value && /^[a-z0-9_-]{1,64}$/.test(value)) headers.set(name, value);
    }
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

export async function proxyProcessing(request, env, url) {
  const upload = url.pathname === PROCESS;
  if ((!upload && !JOB.test(url.pathname)) || url.search) return error(404, 'Unknown processing route');
  if (request.method !== (upload ? 'POST' : 'GET')) {
    const response = error(405, 'Method not allowed');
    response.headers.set('Allow', upload ? 'POST' : 'GET');
    return response;
  }
  const { MEDIA_SITE_HOST, MEDIA_ORIGIN_HOST, MEDIA_ACCESS_TEAM_HOST, MEDIA_ACCESS_AUD,
    MEDIA_ORIGIN_TOKEN, MEDIA_ACCESS_CLIENT_ID, MEDIA_ACCESS_CLIENT_SECRET } = env;
  const ownerMode = url.origin === OWNER_SITE;
  if (!ownerMode && (typeof MEDIA_SITE_HOST !== 'string' || !HOST.test(MEDIA_SITE_HOST) || url.origin !== `https://${MEDIA_SITE_HOST}`)) {
    return error(404, 'Media processing is not enabled on this host');
  }
  if (!ownerMode && (typeof MEDIA_ORIGIN_HOST !== 'string' || !HOST.test(MEDIA_ORIGIN_HOST) || MEDIA_SITE_HOST === MEDIA_ORIGIN_HOST ||
      typeof MEDIA_ACCESS_TEAM_HOST !== 'string' || !TEAM.test(MEDIA_ACCESS_TEAM_HOST) ||
      [MEDIA_ACCESS_AUD, MEDIA_ORIGIN_TOKEN].some((v) => typeof v !== 'string' || !HEX.test(v)) ||
      typeof MEDIA_ACCESS_CLIENT_SECRET !== 'string' || !/^[a-zA-Z0-9_-]{32,256}$/.test(MEDIA_ACCESS_CLIENT_SECRET) ||
      typeof MEDIA_ACCESS_CLIENT_ID !== 'string' || !/^[a-zA-Z0-9_-]{16,128}\.access$/.test(MEDIA_ACCESS_CLIENT_ID))) {
    return error(503, 'Media processing is not configured');
  }
  const origin = request.headers.get('Origin');
  const fetchSite = request.headers.get('Sec-Fetch-Site');
  if (((upload || origin !== null) && origin !== url.origin) || (fetchSite !== null && fetchSite !== 'same-origin')) {
    return error(403, 'Use the media site to process files');
  }
  let headers;
  if (ownerMode) {
    headers = await ownerHeaders(request);
    if (!headers) return error(401, 'Open your private processing link first.');
  } else {
    const token = request.headers.get('Cf-Access-Jwt-Assertion');
    const subject = await accessSubject(token, `https://${MEDIA_ACCESS_TEAM_HOST}`, MEDIA_ACCESS_AUD).catch(() => null);
    if (!subject) return error(401, 'Sign in to process media');
    headers = new Headers({
      'Cf-Access-Client-Id': MEDIA_ACCESS_CLIENT_ID, 'Cf-Access-Client-Secret': MEDIA_ACCESS_CLIENT_SECRET,
      'X-Media-Origin-Token': MEDIA_ORIGIN_TOKEN, 'X-Media-Subject': subject
    });
  }
  let body;
  let overLimit = false;
  const deadline = AbortSignal.timeout(60_000);
  if (upload) {
    const contentType = request.headers.get('Content-Type');
    const length = request.headers.get('Content-Length');
    if (length !== null && !/^\d{1,12}$/.test(length)) return error(400, 'Invalid upload length');
    if (length !== null && Number(length) > LIMIT) return error(413, 'Upload exceeds 48 MiB');
    if (!request.body || !contentType || contentType.length > 512 || !/^multipart\/form-data\s*;/i.test(contentType) ||
        request.headers.has('Content-Encoding')) return error(415, 'Expected a multipart upload');
    headers.set('Content-Type', contentType);
    let bytes = 0;
    body = request.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > LIMIT) {
          overLimit = true;
          controller.error(new Error('Upload too large'));
        } else {
          controller.enqueue(chunk);
        }
      }
    }));
  }
  try {
    const upstream = await fetch(`https://${ownerMode ? OWNER_ORIGIN_HOST : MEDIA_ORIGIN_HOST}${url.pathname}`, {
      method: request.method, headers, body, redirect: 'manual', signal: deadline, cache: 'no-store',
      ...(upload && { duplex: 'half' })
    });
    if (overLimit) {
      upstream.body?.cancel().catch(() => {});
      return error(413, 'Upload exceeds 48 MiB');
    }
    return proxyResponse(upstream, url.pathname, upload);
  } catch {
    if (overLimit) return error(413, 'Upload exceeds 48 MiB');
    return error(deadline.aborted ? 504 : 502, 'Media backend unavailable');
  }
}
