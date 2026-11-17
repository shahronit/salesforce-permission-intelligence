import type { FastifyRequest } from 'fastify';
import { getSession } from './auth.js';

export function requestUserId(req: FastifyRequest): string | null {
  return getSession(req)?.user_id ?? null;
}

/** Restrict list queries to the signed-in user. Tests (no user on the session) see every row. */
export function ownedSql(req: FastifyRequest, column = 'user_id') {
  const id = requestUserId(req);
  if (!id) return { sql: '', params: [] as string[] };
  return { sql: ` AND ${column} = ?`, params: [id] };
}

export function isOwned(req: FastifyRequest, userId: string | null | undefined) {
  const id = requestUserId(req);
  if (!id) return true;
  return userId === id;
}
