// Cloudflare Access signs application tokens with the team's rotating RSA keys.
// The team and application audience are configured by the operator.
function parsePart(encoded) {
  return JSON.parse(new TextDecoder().decode(decodeBase64Url(encoded)));
}

function decodeBase64Url(encoded) {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('Invalid token encoding');
  return Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

const keyCache = new Map();
async function accessKeys(issuer, kid) {
  const now = Date.now();
  const cached = keyCache.get(issuer);
  // On rotation, refresh an unrecognized key once even before the normal expiry.
  if (cached && now - cached.time < 300_000 &&
      (cached.keys.some(key => key.kid === kid) || now - cached.time < 10_000)) return cached.keys;
  const response = await fetch(issuer + '/cdn-cgi/access/certs', {redirect: 'manual'});
  if (!response.ok) throw new Error('Access keys unavailable');
  const {keys} = await response.json();
  if (!Array.isArray(keys)) throw new Error('Invalid Access key set');
  keyCache.set(issuer, {time: now, keys});
  return keys;
}

export async function accessIdentity(request, env, keysFor = accessKeys) {
  const token = request.headers.get('Cf-Access-Jwt-Assertion');
  if (!token || token.length > 32_768) return null;
  const team = env.ACCESS_TEAM_DOMAIN || '';
  const audience = env.ACCESS_AUD;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(team) || !audience)
    throw new Error('Configure ACCESS_TEAM_DOMAIN and ACCESS_AUD');
  const issuer = 'https://' + team;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, claims, signature;
  try {
    header = parsePart(parts[0]);
    claims = parsePart(parts[1]);
    signature = decodeBase64Url(parts[2]);
  } catch {
    return null;
  }
  const now = Date.now() / 1000;
  if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid ||
      !claims || claims.iss !== issuer || ![claims.aud].flat().includes(audience) ||
      !Number.isFinite(claims.exp) || claims.exp <= now ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) ||
      (claims.type !== undefined && claims.type !== 'app') ||
      typeof claims.email !== 'string' || !claims.email.trim()) return null;

  const keys = await keysFor(issuer, header.kid);
  const jwk = keys.find(key => key.kid === header.kid && key.kty === 'RSA' &&
    (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, {name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256'}, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature,
    new TextEncoder().encode(parts[0] + '.' + parts[1]));
  return ok ? {email: claims.email.trim().toLowerCase()} : null;
}
