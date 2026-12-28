import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { db, User } from './db';
import { DATA_DIR } from './persistence';

function resolveJwtSecret(): string {
  const envSecret = (process.env.SECRET_KEY || '').trim();
  if (envSecret && envSecret.length >= 24 && !envSecret.includes('change_this')) {
    return envSecret;
  }
  const secretFile = path.join(DATA_DIR, '.jwt_secret');
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (fs.existsSync(secretFile)) {
    const existing = fs.readFileSync(secretFile, 'utf-8').trim();
    if (existing.length >= 32) return existing;
  }
  const generated = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(secretFile, generated, { mode: 0o600 });
  return generated;
}

const JWT_SECRET = resolveJwtSecret();
const ACCESS_TOKEN_EXPIRE_MINUTES = Number(process.env.JWT_EXPIRE_MINUTES || 60 * 24); // 24 hours default

// In-memory revoked token JTIs (persisted logout support within process lifecycle)
const revokedTokens = new Set<string>();

export interface TokenPayload {
  sub: string;
  uid: number;
  role: string;
  jti: string;
  iat?: number;
  exp?: number;
}

export function createAccessToken(
  payload: { sub: string; uid: number; role: string },
  expiresInMinutes: number = ACCESS_TOKEN_EXPIRE_MINUTES
): string {
  const jti = crypto.randomBytes(16).toString('hex');
  return jwt.sign({ ...payload, jti }, JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: `${expiresInMinutes}m`
  });
}

export function revokeToken(token: string) {
  const decoded = verifyToken(token);
  if (decoded?.jti) {
    revokedTokens.add(decoded.jti);
  }
}

export function verifyToken(token: string): TokenPayload | null {
  try {
    const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as TokenPayload;
    if (!decoded || !decoded.sub || !decoded.jti) return null;
    if (revokedTokens.has(decoded.jti)) return null;
    return decoded;
  } catch {
    return null;
  }
}

export interface AuthenticatedRequest extends Request {
  user?: User;
  token?: string;
}

function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const t = authHeader.slice(7).trim();
    return t || null;
  }
  return null;
}

/**
 * Strict JWT authentication middleware.
 * Rejects missing, malformed, expired, revoked, or unknown-user tokens with 401.
 * Never falls back to another user or auto-provisions accounts.
 */
export function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  if (!token) {
    return res.status(401).json({ detail: 'Authentication required. Please sign in.' });
  }

  const decoded = verifyToken(token);
  if (!decoded) {
    return res.status(401).json({ detail: 'Invalid or expired session token. Please sign in again.' });
  }

  const user = db.users.find(
    u => u.email.toLowerCase() === decoded.sub.toLowerCase() && Number(u.id) === Number(decoded.uid)
  );
  if (!user || !user.is_active) {
    return res.status(401).json({ detail: 'Account not found or deactivated.' });
  }

  req.user = user;
  req.token = token;
  next();
}

export function requireRole(...allowedRoles: Array<User['role']>) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ detail: 'Authentication required.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        detail: `Access denied. Required role: ${allowedRoles.join(' or ')}.`
      });
    }
    next();
  };
}

export function optionalAuthMiddleware(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  const token = extractBearerToken(req);
  if (token) {
    const decoded = verifyToken(token);
    if (decoded) {
      const user = db.users.find(
        u => u.email.toLowerCase() === decoded.sub.toLowerCase() && Number(u.id) === Number(decoded.uid)
      );
      if (user && user.is_active) {
        req.user = user;
        req.token = token;
      }
    }
  }
  next();
}
