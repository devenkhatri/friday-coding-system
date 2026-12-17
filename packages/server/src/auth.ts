import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { one, run, insert, getSetting } from './db.js';
import { HttpError, nowIso } from './util.js';
import type { UserRow, InviteRow } from './db/rows.js';
import type { User } from '@friday/shared';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- standard Express pattern for augmenting Request
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

export interface AuthedRequest extends Request {
  user: User;
}

const SESSION_COOKIE = 'friday_session';
const SESSION_DAYS = 30;
const AVATAR_COLORS = ['#6e8bff', '#3fce7c', '#f2b13d', '#f0616d', '#38bdf8', '#c084fc', '#fb923c', '#2dd4bf'];

// ---------- passwords (scrypt, no external deps) ----------

export function hashPassword(password: string): string {
  if (password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// ---------- users ----------

export function userCount(): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM users')!.c;
}

export function createUser(opts: { email: string; name: string; password?: string; role: string }): User {
  const email = String(opts.email ?? '')
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'valid email required');
  const name = String(opts.name ?? '').trim();
  if (!name) throw new HttpError(400, 'name is required');
  if (one('SELECT id FROM users WHERE email = ?', email))
    throw new HttpError(400, 'an account with this email already exists');
  const id = insert('users', {
    email,
    name,
    password_hash: opts.password ? hashPassword(opts.password) : null,
    role: opts.role,
    avatar_color: AVATAR_COLORS[userCount() % AVATAR_COLORS.length],
    created_at: nowIso(),
  });
  return publicUser(one<UserRow>('SELECT * FROM users WHERE id = ?', id)!);
}

export function publicUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role as User['role'],
    avatar_color: row.avatar_color,
  };
}

// ---------- sessions ----------

export function createSession(res: Response, userId: number): void {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400_000);
  insert('sessions', { token, user_id: userId, created_at: nowIso(), expires_at: expires.toISOString() });
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    expires,
    path: '/',
  });
}

export function destroySession(req: Request, res: Response): void {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const token = cookies?.[SESSION_COOKIE];
  if (typeof token === 'string') run('DELETE FROM sessions WHERE token = ?', token);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function userFromRequest(req: Request): User | null {
  const cookies = req.cookies as Record<string, unknown> | undefined;
  const token = cookies?.[SESSION_COOKIE];
  if (typeof token !== 'string') return null;
  const row = one<UserRow>(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?`,
    token,
    nowIso(),
  );
  return row ? publicUser(row) : null;
}

// ---------- middleware ----------

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const user = userFromRequest(req);
  if (!user) {
    res.status(401).json({ error: 'not signed in' });
    return;
  }
  (req as AuthedRequest).user = user;
  next();
}

export function requireInstanceAdmin(req: Request, res: Response, next: NextFunction): void {
  const user = (req as AuthedRequest).user;
  if (user.role !== 'owner' && user.role !== 'admin') {
    res.status(403).json({ error: 'admin access required' });
    return;
  }
  next();
}

// Instance owner/admin can access every project; members need membership.
export function projectRole(user: User, projectId: number): 'admin' | 'member' | null {
  if (user.role === 'owner' || user.role === 'admin') return 'admin';
  const m = one<{ role: string }>(
    'SELECT role FROM project_members WHERE project_id = ? AND user_id = ?',
    projectId,
    user.id,
  );
  return m ? (m.role === 'admin' ? 'admin' : 'member') : null;
}

export function requireProject(user: User, projectId: number, opts: { admin?: boolean } = {}): void {
  const role = projectRole(user, projectId);
  if (!role) throw new HttpError(404, 'project not found');
  if (opts.admin && role !== 'admin') throw new HttpError(403, 'project admin access required');
}

// ---------- invites ----------

export function createInvite(createdBy: number, role: string, projectId: number | null): string {
  const token = crypto.randomBytes(24).toString('hex');
  insert('invites', {
    token,
    role: ['admin', 'member'].includes(role) ? role : 'member',
    project_id: projectId,
    created_by: createdBy,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
    used_by: null,
  });
  return token;
}

export function getInvite(token: string): InviteRow {
  const inv = one<InviteRow>('SELECT * FROM invites WHERE token = ?', token);
  if (!inv || inv.used_by || inv.expires_at < nowIso())
    throw new HttpError(404, 'this invite link is invalid or expired');
  return inv;
}

export function isGoogleConfigured(): boolean {
  return !!(getSetting('google_client_id') && getSetting('google_client_secret'));
}
