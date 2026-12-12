'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const issuer = 'https://id.example.test';
const audience = 'https://trellis.thejeffer.net';
const token = 'a-test-token-that-is-not-a-credential';
const tokenFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'auth-gate-test-')), 'tokens.json');
fs.writeFileSync(tokenFile, JSON.stringify({
  tokens: [{
    id: 'test-client',
    subject: 'test-user',
    name: 'test client',
    sha256: crypto.createHash('sha256').update(token).digest('hex'),
    scopes: ['trellis:generate'],
    expires: '2099-01-01T00:00:00Z',
  }],
}));

process.env.POCKET_ID_ISSUER = issuer;
process.env.JWT_AUDIENCE = audience;
process.env.TOKENS_FILE = tokenFile;

const { server, verifyJwt, verifyPat } = require('./auth-gate.js');
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const originalFetch = globalThis.fetch;
let baseUrl;

function makeJwt(claimOverrides = {}, headerOverrides = {}) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'RS256', typ: 'at+jwt', kid: 'test-key', ...headerOverrides });
  const claims = encode({
    iss: issuer,
    aud: audience,
    sub: 'client-opencode',
    scope: 'trellis:generate',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claimOverrides,
  });
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

before(async () => {
  globalThis.fetch = async (input, options) => {
    const url = String(input);
    if (url === `${issuer}/.well-known/openid-configuration`) {
      return new Response(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }), { status: 200 });
    }
    if (url === `${issuer}/jwks`) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    return originalFetch(input, options);
  };
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  globalThis.fetch = originalFetch;
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(path.dirname(tokenFile), { recursive: true, force: true });
});

test('accepts a scoped, unexpired opaque token for Trellis generation', async () => {
  const response = await fetch(`${baseUrl}/auth`, {
    headers: {
      authorization: `Bearer ${token}`,
      'x-forwarded-method': 'POST',
      'x-forwarded-uri': '/generate',
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('remote-user'), 'test-user');
  assert.equal(verifyPat(token, 'ollama:invoke'), null);
});

test('authorizes every documented upstream route with the Trellis scope', async () => {
  const routes = [
    ['GET', '/health'],
    ['GET', '/capabilities'],
    ['POST', '/generate'],
    ['POST', '/refine'],
    ['POST', '/jobs'],
    ['GET', '/jobs/job_123-abc'],
    ['GET', '/jobs/job_123-abc/result'],
    ['DELETE', '/jobs/job_123-abc'],
  ];
  for (const [method, path] of routes) {
    const response = await fetch(`${baseUrl}/auth`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-forwarded-method': method,
        'x-forwarded-uri': path,
      },
    });
    assert.equal(response.status, 200, `${method} ${path} should be authorized`);
  }
});

test('requires credentials on every route and rejects unsupported methods and paths', async () => {
  const request = (method, path, authorization) => fetch(`${baseUrl}/auth`, {
    headers: {
      ...(authorization ? { authorization } : {}),
      'x-forwarded-method': method,
      'x-forwarded-uri': path,
    },
  });
  const routes = [
    ['GET', '/health'],
    ['GET', '/capabilities'],
    ['POST', '/generate'],
    ['POST', '/refine'],
    ['POST', '/jobs'],
    ['GET', '/jobs/job_123-abc'],
    ['GET', '/jobs/job_123-abc/result'],
    ['DELETE', '/jobs/job_123-abc'],
  ];
  for (const [method, path] of routes) {
    assert.equal((await request(method, path)).status, 401, `${method} ${path} must require a token`);
    assert.equal((await request(method, path, 'Bearer wrong')).status, 401, `${method} ${path} must reject a bad token`);
  }
  assert.equal((await request('PUT', '/generate', `Bearer ${token}`)).status, 403);
  assert.equal((await request('POST', '/capabilities', `Bearer ${token}`)).status, 403);
  assert.equal((await request('GET', '/jobs/job_123-abc/cancel', `Bearer ${token}`)).status, 403);
  assert.equal((await request('GET', '/jobs/job_123-abc/result/extra', `Bearer ${token}`)).status, 403);
  assert.equal((await request('GET', '/api/version', `Bearer ${token}`)).status, 403);
});

test('allows unauthenticated CORS preflight only on documented routes', async () => {
  assert.equal((await fetch(`${baseUrl}/auth`, {
    headers: {
      'x-forwarded-method': 'OPTIONS',
      'x-forwarded-uri': '/generate',
    },
  })).status, 200);
  assert.equal((await fetch(`${baseUrl}/auth`, {
    headers: {
      'x-forwarded-method': 'OPTIONS',
      'x-forwarded-uri': '/jobs/job_123-abc/result',
    },
  })).status, 200);
  assert.equal((await fetch(`${baseUrl}/auth`, {
    headers: {
      'x-forwarded-method': 'OPTIONS',
      'x-forwarded-uri': '/undocumented',
    },
  })).status, 403);
});

test('validates Pocket ID JWT signature, issuer, audience, expiry, and Trellis scope', async () => {
  const validJwt = makeJwt();
  const valid = await verifyJwt(validJwt, 'trellis:generate');
  const invalidSignature = validJwt.split('.');
  invalidSignature[2] = `${invalidSignature[2][0] === 'A' ? 'B' : 'A'}${invalidSignature[2].slice(1)}`;
  assert.equal(valid.user, 'client-opencode');
  assert.equal(await verifyJwt(makeJwt({ aud: 'https://wrong.example' }), 'trellis:generate'), null);
  assert.equal(await verifyJwt(makeJwt({ exp: Math.floor(Date.now() / 1000) - 1 }), 'trellis:generate'), null);
  assert.equal(await verifyJwt(makeJwt({ scope: 'ollama:invoke' }), 'trellis:generate'), null);
  assert.equal(await verifyJwt(makeJwt({ iss: 'https://wrong.example' }), 'trellis:generate'), null);
  assert.equal(await verifyJwt(makeJwt({}, { typ: 'JWT' }), 'trellis:generate'), null);
  assert.equal(await verifyJwt(invalidSignature.join('.'), 'trellis:generate'), null);
});
