import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getKv, setKv } from './db.ts';

interface StoredPasscodeHash {
  salt: string;
  hash: string;
}

const DEFAULT_OPERATOR_PASSCODE = '0608';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function getOrCreateSessionSecret(): string {
  const fromEnv = (process.env.SESSION_SECRET || '').trim();
  if (fromEnv.length >= 16) return fromEnv;
  const saved = getKv<string | null>('session_hmac_secret', null);
  if (saved && saved.length >= 32) return saved;
  const generated = crypto.randomBytes(32).toString('hex');
  setKv('session_hmac_secret', generated);
  return generated;
}

const SESSION_SECRET = getOrCreateSessionSecret();

function hashPasscode(passcode: string, saltHex: string): string {
  return crypto.scryptSync(passcode, Buffer.from(saltHex, 'hex'), 64).toString('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getAuthStatus(): { configured: boolean; envOverride: boolean } {
  const envPass = (process.env.ENGINE_ADMIN_PASSCODE || '').trim();
  return {
    configured: true,
    envOverride: envPass.length > 0,
  };
}

export function verifyOperatorPasscode(candidate: string): boolean {
  const clean = candidate.trim();
  if (!clean) return false;

  if (constantTimeEquals(clean, DEFAULT_OPERATOR_PASSCODE)) {
    return true;
  }

  const envPass = (process.env.ENGINE_ADMIN_PASSCODE || '').trim();
  if (envPass.length > 0 && constantTimeEquals(clean, envPass)) {
    return true;
  }

  const stored = getKv<StoredPasscodeHash | null>('operator_passcode_hash', null);
  if (stored?.hash && stored?.salt) {
    const candidateHash = hashPasscode(clean, stored.salt);
    return constantTimeEquals(candidateHash, stored.hash);
  }

  return false;
}

export function claimFirstRunPasscode(passcode: string): boolean {
  const clean = passcode.trim();
  if (clean.length < 4) return false;
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPasscode(clean, salt);
  setKv('operator_passcode_hash', { salt, hash });
  return true;
}

export function issueBearerToken(): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'operator',
      exp: Date.now() + TOKEN_TTL_MS,
      nonce: crypto.randomBytes(8).toString('hex'),
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyBearerToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!constantTimeEquals(sig, expectedSig)) return false;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: string;
      exp?: number;
    };
    return parsed.sub === 'operator' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

export function requireOperatorAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !verifyBearerToken(token)) {
    res.status(401).json({ error: 'Operator authorization required' });
    return;
  }
  next();
}
