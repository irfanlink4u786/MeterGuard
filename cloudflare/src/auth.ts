// Password hashing, JWT and signed-URL helpers built on Web Crypto (no Node APIs).
import bcrypt from 'bcryptjs';

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const fromB64url = (s: string) => {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
};

// ---------- passwords ----------
const PBKDF2_ITER = 100_000; // Workers cap PBKDF2 at 100k iterations

async function pbkdf2(password: string, salt: Uint8Array, iterations: number) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

export async function hashPassword(password: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITER}$${b64url(salt)}$${b64url(await pbkdf2(password, salt, PBKDF2_ITER))}`;
}

/** Verifies PBKDF2 hashes and bcrypt hashes migrated from Supabase Auth. */
export async function verifyPassword(password: string, stored: string): Promise<{ ok: boolean; upgrade: boolean }> {
  if (stored.startsWith('pbkdf2$')) {
    const [, iter, salt, hash] = stored.split('$');
    const got = await pbkdf2(password, fromB64url(salt), Number(iter));
    return { ok: timingSafeEqual(got, fromB64url(hash)), upgrade: Number(iter) < PBKDF2_ITER };
  }
  if (/^\$2[aby]\$/.test(stored)) return { ok: await bcrypt.compare(password, stored), upgrade: true };
  return { ok: false, upgrade: false };
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---------- HMAC / JWT ----------
const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string, purpose: string) {
  const id = purpose + ':' + secret;
  if (!keyCache.has(id)) keyCache.set(id, crypto.subtle.importKey('raw', enc.encode(purpose + ':' + secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
  return keyCache.get(id)!;
}
export async function hmac(secret: string, purpose: string, data: string) {
  return b64url(await crypto.subtle.sign('HMAC', await hmacKey(secret, purpose), enc.encode(data)));
}
export async function hmacVerify(secret: string, purpose: string, data: string, sig: string) {
  try { return await crypto.subtle.verify('HMAC', await hmacKey(secret, purpose), fromB64url(sig), enc.encode(data)); } catch { return false; }
}

export interface Claims { sub: string; sid: string; role: string; exp: number; iat: number }

export async function signJwt(secret: string, claims: Claims) {
  const head = b64url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64url(enc.encode(JSON.stringify(claims)));
  return `${head}.${body}.${await hmac(secret, 'jwt', head + '.' + body)}`;
}

export async function verifyJwt(secret: string, token: string): Promise<Claims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  if (!(await hmacVerify(secret, 'jwt', parts[0] + '.' + parts[1], parts[2]))) return null;
  try {
    const c = JSON.parse(new TextDecoder().decode(fromB64url(parts[1]))) as Claims;
    return c.exp > Date.now() / 1000 ? c : null;
  } catch { return null; }
}

export const randomToken = (bytes = 32) => b64url(crypto.getRandomValues(new Uint8Array(bytes)));
export async function sha256(s: string) { return b64url(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
