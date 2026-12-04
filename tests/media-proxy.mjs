import assert from 'node:assert/strict';
import { test } from 'node:test';
import worker from '../public/_worker.js';

const env = {
  MEDIA_SITE_HOST: 'media.example.com', MEDIA_ORIGIN_HOST: 'origin.example.com',
  MEDIA_ACCESS_TEAM_HOST: 'fixture.cloudflareaccess.com', MEDIA_ACCESS_AUD: 'a'.repeat(64),
  MEDIA_ORIGIN_TOKEN: 'b'.repeat(64), MEDIA_ACCESS_CLIENT_ID: `${'c'.repeat(32)}.access`,
  MEDIA_ACCESS_CLIENT_SECRET: 'd'.repeat(64)
};
const site = `https://${env.MEDIA_SITE_HOST}`;
const issuer = `https://${env.MEDIA_ACCESS_TEAM_HOST}`;
const backend = `https://${env.MEDIA_ORIGIN_HOST}`;
const path = `/api/process/${'f'.repeat(32)}`;
const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
const keys = await crypto.subtle.generateKey(alg, true, ['sign', 'verify']);
const jwk = { ...await crypto.subtle.exportKey('jwk', keys.publicKey), kid: 'fixture' };
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
async function jwt(overrides = {}) {
  const iat = Math.floor(Date.now() / 1000);
  const data = `${encode({ alg: 'RS256', kid: 'fixture' })}.${encode({ iss: issuer, aud: [env.MEDIA_ACCESS_AUD],
    type: 'app', sub: 'person-1', iat, exp: iat + 3600, ...overrides })}`;
  const sig = await crypto.subtle.sign(alg, keys.privateKey, Buffer.from(data));
  return `${data}.${Buffer.from(sig).toString('base64url')}`;
}
const token = await jwt();
const forbidden = () => { throw new Error('Unapproved outbound request'); };
const upload = (token, headers = {}, url = `${site}/api/process`) => {
  const body = new FormData();
  body.set('file', new Blob(['fixture']), 'photo.png');
  return new Request(url, { method: 'POST', body, headers: { Origin: site, ...token && { 'Cf-Access-Jwt-Assertion': token }, ...headers } });
};
const poll = () => new Request(`${site}${path}`, { headers: { 'Cf-Access-Jwt-Assertion': token } });

await test('rejects anonymous, preview, cross-origin, wrong method and invalid JWT before origin', async (t) => {
  t.mock.method(globalThis, 'fetch', forbidden);
  for (const [req, status] of [
    [upload(null), 401], [upload(token, {}, 'https://preview.pages.dev/api/process'), 404],
    [upload(token, { Origin: 'https://other.invalid' }), 403], [upload(token, { 'Sec-Fetch-Site': 'same-site' }), 403],
    [upload(await jwt({ exp: 1 })), 401], [upload(await jwt({ aud: ['other'] })), 401],
    [new Request(`${site}${path}`, { method: 'DELETE' }), 405],
    [new Request(`${site}${path}?q=x`), 404], [new Request(`${site}/api/docs`), 404]
  ]) assert.equal((await worker.fetch(req, env)).status, status);
  assert.equal((await worker.fetch(upload(token), { ...env, MEDIA_ORIGIN_HOST: 'localhost:8789' })).status, 503);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

await test('verifies signature, isolates request headers, streams job and result without redirects or caching', async (t) => {
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === `${issuer}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
    assert.equal(url, hits++ === 0 ? `${backend}/api/process` : `${backend}${path}`);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    assert.deepEqual(Object.fromEntries([...init.headers].filter(([key]) => key !== 'content-type')), {
      'cf-access-client-id': env.MEDIA_ACCESS_CLIENT_ID, 'cf-access-client-secret': env.MEDIA_ACCESS_CLIENT_SECRET,
      'x-media-origin-token': env.MEDIA_ORIGIN_TOKEN, 'x-media-subject': 'person-1'
    });
    if (init.method === 'POST') {
      const form = await new Response(init.body, { headers: { 'Content-Type': init.headers.get('Content-Type') } }).formData();
      assert.equal(await form.get('file').text(), 'fixture');
      return Response.json({ status: 'pending' }, { status: 202, headers: { Location: path, 'Retry-After': '2', 'Set-Cookie': 'private=1' } });
    }
    return new Response('result', { headers: { 'Content-Type': 'video/mp4', 'X-SynthID-Status': 'unverified', 'Access-Control-Allow-Origin': '*' } });
  });
  const forged = `${token.split('.').slice(0, 2).join('.')}.${'A'.repeat(342)}`;
  assert.equal((await worker.fetch(upload(forged), env)).status, 401);
  const accepted = await worker.fetch(upload(token, { Cookie: 'private=1', Authorization: 'client', 'X-Media-Subject': 'forged' }), env);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get('Location'), path);
  assert.equal(accepted.headers.get('Retry-After'), '2');
  assert.equal(accepted.headers.get('Set-Cookie'), null);
  const result = await worker.fetch(poll(), env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Cache-Control'), 'no-store');
  assert.equal(result.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal(result.headers.get('X-SynthID-Status'), 'unverified');
  assert.equal(await result.text(), 'result');
  assert.equal(hits, 2);
});

await test('rejects upstream redirects, changed poll locations, and oversized declared and streamed bodies', async (t) => {
  let reply;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(url.startsWith(backend));
    if (init.body) await new Response(init.body).arrayBuffer();
    return reply.clone();
  });
  reply = Response.redirect('https://elsewhere.invalid');
  assert.equal((await worker.fetch(poll(), env)).status, 502);
  reply = Response.json({}, { status: 202, headers: { Location: `/api/process/${'e'.repeat(32)}` } });
  assert.equal((await worker.fetch(poll(), env)).status, 502);
  assert.equal((await worker.fetch(upload(token, { 'Content-Length': '50348033' }), env)).status, 413);
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(49 * 1024 * 1024)); c.close(); } });
  const req = new Request(`${site}/api/process`, { method: 'POST', body, duplex: 'half', headers: {
    Origin: site, 'Cf-Access-Jwt-Assertion': token, 'Content-Type': 'multipart/form-data; boundary=x'
  } });
  assert.equal((await worker.fetch(req, env)).status, 413);
  assert.equal(globalThis.fetch.mock.callCount(), 3);
});
