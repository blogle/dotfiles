'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const port = Number(process.env.PORT || 8080);
const issuer = (process.env.POCKET_ID_ISSUER || 'https://id.thejeffer.net').replace(/\/$/, '');
const audience = process.env.JWT_AUDIENCE || 'https://trellis.thejeffer.net';
const tokensFile = process.env.TOKENS_FILE || '/run/tokens/tokens.json';
const jwksTtlMs = Number(process.env.JWKS_CACHE_SECONDS || 900) * 1000;
const allowedRoutes = [
  ['GET', /^\/health$/, 'trellis:generate'],
  ['GET', /^\/capabilities$/, 'trellis:generate'],
  ['POST', /^\/generate$/, 'trellis:generate'],
  ['POST', /^\/refine$/, 'trellis:generate'],
  ['POST', /^\/jobs$/, 'trellis:generate'],
  ['GET', /^\/jobs\/[\w-]+$/, 'trellis:generate'],
  ['GET', /^\/jobs\/[\w-]+\/result$/, 'trellis:generate'],
  ['DELETE', /^\/jobs\/[\w-]+$/, 'trellis:generate'],
  ['OPTIONS', /^\/health$/],
  ['OPTIONS', /^\/capabilities$/],
  ['OPTIONS', /^\/generate$/],
  ['OPTIONS', /^\/refine$/],
  ['OPTIONS', /^\/jobs$/],
  ['OPTIONS', /^\/jobs\/[\w-]+$/],
  ['OPTIONS', /^\/jobs\/[\w-]+\/result$/],
];

let jwksCache = { expiresAt: 0, refreshedAt: 0, keys: [] };

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function loadTokens() {
  try {
    const data = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    if (!data || !Array.isArray(data.tokens) || data.tokens.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      throw new Error('tokens must be an array of token objects');
    }
    return data.tokens;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function loadJwks(force = false) {
  if (!force && jwksCache.expiresAt > Date.now()) return jwksCache.keys;

  const discoveryResponse = await fetch(`${issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!discoveryResponse.ok) throw new Error(`OIDC discovery returned ${discoveryResponse.status}`);
  const discovery = await discoveryResponse.json();
  if (discovery.issuer !== issuer || typeof discovery.jwks_uri !== 'string') {
    throw new Error('OIDC discovery issuer or jwks_uri did not match configuration');
  }

  const jwksUrl = new URL(discovery.jwks_uri);
  if (jwksUrl.protocol !== 'https:' || jwksUrl.origin !== new URL(issuer).origin) {
    throw new Error('JWKS endpoint must use HTTPS on the configured issuer origin');
  }
  const jwksResponse = await fetch(jwksUrl, { signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (!jwksResponse.ok) throw new Error(`JWKS endpoint returned ${jwksResponse.status}`);
  const jwks = await jwksResponse.json();
  if (!Array.isArray(jwks.keys)) throw new Error('JWKS document has no keys array');
  jwksCache = { expiresAt: Date.now() + jwksTtlMs, refreshedAt: Date.now(), keys: jwks.keys };
  return jwksCache.keys;
}

function decodeSegment(segment) {
  return Buffer.from(segment, 'base64url');
}

function hasScope(claims, requiredScope) {
  const scopes = [
    ...(typeof claims.scope === 'string' ? claims.scope.split(/\s+/) : []),
    ...(Array.isArray(claims.scope) ? claims.scope : []),
    ...(Array.isArray(claims.permissions) ? claims.permissions : []),
  ];
  return scopes.includes(requiredScope);
}

async function verifyJwt(token, requiredScope) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  let header;
  let claims;
  try {
    header = JSON.parse(decodeSegment(parts[0]).toString('utf8'));
    claims = JSON.parse(decodeSegment(parts[1]).toString('utf8'));
  } catch {
    return null;
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)
      || !claims || typeof claims !== 'object' || Array.isArray(claims)
      || header.alg !== 'RS256' || header.typ !== 'at+jwt' || typeof header.kid !== 'string') return null;

  const usableKey = (candidate) => candidate.kid === header.kid
    && candidate.kty === 'RSA'
    && (candidate.use === undefined || candidate.use === 'sig')
    && (candidate.alg === undefined || candidate.alg === 'RS256');
  let key = (await loadJwks()).find(usableKey);
  if (!key) {
    const recentlyRefreshed = Date.now() - jwksCache.refreshedAt < 30_000;
    if (!recentlyRefreshed) key = (await loadJwks(true)).find(usableKey);
  }
  if (!key) return null;

  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey({ key, format: 'jwk' });
    signatureValid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      decodeSegment(parts[2]),
    );
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!signatureValid
      || claims.iss !== issuer
      || !audiences.includes(audience)
      || !Number.isFinite(claims.exp)
      || claims.exp <= now
      || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now))
      || !hasScope(claims, requiredScope)
      || typeof claims.sub !== 'string'
      || claims.sub.length === 0) return null;

  return {
    user: claims.sub,
    name: typeof claims.name === 'string' ? claims.name : claims.client_id || claims.sub,
    email: typeof claims.email === 'string' ? claims.email : '',
    groups: Array.isArray(claims.groups) ? claims.groups.join(',') : '',
    sub: claims.sub,
  };
}

function verifyPat(token, requiredScope) {
  const suppliedHash = crypto.createHash('sha256').update(token).digest();
  for (const entry of loadTokens()) {
    if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) continue;
    const expectedHash = Buffer.from(entry.sha256, 'hex');
    if (!crypto.timingSafeEqual(suppliedHash, expectedHash)) continue;
    const expiresAt = typeof entry.expires === 'string' ? Date.parse(entry.expires) : Number.NaN;
    if (typeof entry.subject !== 'string'
        || !Array.isArray(entry.scopes)
        || !entry.scopes.includes(requiredScope)
        || !Number.isFinite(expiresAt)
        || expiresAt <= Date.now()) return null;
    return {
      user: entry.subject,
      name: typeof entry.name === 'string' ? entry.name : entry.id || entry.subject,
      email: '',
      groups: '',
      sub: entry.id || entry.subject,
    };
  }
  return null;
}

function safeHeader(value) {
  return String(value).replace(/[^\x20-\x7E]/g, '?').slice(0, 256);
}

function requestPath(req) {
  const forwardedUri = req.headers['x-forwarded-uri'];
  if (typeof forwardedUri !== 'string') return null;
  try {
    return new URL(forwardedUri, 'http://forwarded.invalid').pathname;
  } catch {
    return null;
  }
}

function hasDuplicateAuthorization(req) {
  const names = req.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'authorization');
  return names.length !== 1;
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/readyz')) {
    if (req.url === '/readyz') {
      try {
        loadTokens();
      } catch (error) {
        console.error(`readiness check failed: ${error.message}`);
        return json(res, 503, { error: 'token configuration unavailable' });
      }
    }
    return json(res, 200, { status: 'ok' });
  }

  if (req.method !== 'GET' || req.url !== '/auth') {
    return json(res, 404, { error: 'not found' });
  }

  const method = req.headers['x-forwarded-method'];
  const path = requestPath(req);
  const route = allowedRoutes.find(([allowedMethod, allowedPath]) => method === allowedMethod && path && allowedPath.test(path));
  if (!route) return json(res, 403, { error: 'route is not allowed for this API token' });
  if (method === 'OPTIONS') {
    res.writeHead(200);
    return res.end();
  }
  const requiredScope = route[2];

  const authorization = req.headers.authorization;
  if (typeof authorization !== 'string' || hasDuplicateAuthorization(req)) {
    return json(res, 401, { error: 'bearer token required' }, { 'www-authenticate': 'Bearer realm="trellis"' });
  }
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  if (!match) return json(res, 401, { error: 'bearer token required' }, { 'www-authenticate': 'Bearer realm="trellis"' });

  let identity;
  try {
    identity = match[1].split('.').length === 3
      ? await verifyJwt(match[1], requiredScope)
      : verifyPat(match[1], requiredScope);
  } catch (error) {
    console.error(`authentication check failed: ${error.message}`);
    return json(res, 503, { error: 'authentication service unavailable' });
  }
  if (!identity) {
    return json(res, 401, { error: 'invalid or unauthorized bearer token' }, { 'www-authenticate': 'Bearer realm="trellis"' });
  }

  res.writeHead(200, {
    'remote-user': safeHeader(identity.user),
    'remote-name': safeHeader(identity.name),
    'remote-email': safeHeader(identity.email),
    'remote-groups': safeHeader(identity.groups),
    'remote-sub': safeHeader(identity.sub),
  });
  res.end();
});

if (require.main === module) {
  server.listen(port, '0.0.0.0', () => console.log(`auth-gate listening on ${port}`));
}

module.exports = { server, verifyJwt, verifyPat };
