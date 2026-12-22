import { and, asc, count, eq, inArray, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { canManageProject, requireProjectManager } from './access';
import type { AuthUser } from './auth';
import { parseContext, serializeContext, type CommentContext } from './context';
import { db, schema } from './db';
import { HttpError } from './http';
import { getProject } from './projects';
import { repliesFor, type ReplyDto } from './replies';

export type { ReplyDto };

/** The simulated viewport a comment belongs to – the target DOM differs between the two. */
export type Viewport = 'desktop' | 'phone';

export function normalizeViewport(input: unknown): Viewport {
  return input === 'phone' ? 'phone' : 'desktop';
}

/** The verdict on a comment. `open` is the working set; `approved` and `rejected` are decided. */
export type CommentStatus = 'open' | 'approved' | 'rejected';

export const COMMENT_STATUSES: readonly CommentStatus[] = ['open', 'approved', 'rejected'];

/**
 * Unlike `normalizeViewport`, this throws: a viewport is a display attribute where a wrong value is
 * harmless, a status is a decision record – coercing "aproved" to `open` would silently reopen a
 * decided comment while answering 200.
 */
export function normalizeStatus(input: unknown): CommentStatus {
  if (input === 'open' || input === 'approved' || input === 'rejected') return input;
  throw new HttpError(400, 'status must be open|approved|rejected');
}

export interface CommentDto {
  id: number;
  projectId: number;
  pagePath: string;
  viewport: Viewport;
  body: string;
  selector: string | null;
  xpath: string | null;
  textSnippet: string | null;
  tagName: string | null;
  rectTop: number | null;
  /** What the page reported about its own state when the comment was made; null if nothing. */
  context: CommentContext | null;
  createdAt: string;
  updatedAt: string;
  author: { id: number; name: string | null; email: string };
  mine: boolean;
  status: CommentStatus;
  /** When the verdict was given; null while open. */
  statusAt: string | null;
  /** Who gave it; null while open or when that user has been deleted. */
  statusBy: { id: number; name: string | null; email: string } | null;
  replies: ReplyDto[];
}

/** Second join onto `users`: the author and the person who decided the comment need not be the same. */
const statusSetter = alias(schema.users, 'status_setter');

const selectShape = {
  id: schema.comments.id,
  projectId: schema.comments.projectId,
  pagePath: schema.comments.pagePath,
  viewport: schema.comments.viewport,
  body: schema.comments.body,
  selector: schema.comments.selector,
  xpath: schema.comments.xpath,
  textSnippet: schema.comments.textSnippet,
  tagName: schema.comments.tagName,
  rectTop: schema.comments.rectTop,
  context: schema.comments.context,
  createdAt: schema.comments.createdAt,
  updatedAt: schema.comments.updatedAt,
  status: schema.comments.status,
  statusAt: schema.comments.statusAt,
  authorId: schema.users.id,
  authorName: schema.users.name,
  authorEmail: schema.users.email,
  setterId: statusSetter.id,
  setterName: statusSetter.name,
  setterEmail: statusSetter.email,
};

type Row = Omit<CommentDto, 'author' | 'mine' | 'viewport' | 'status' | 'statusBy' | 'replies' | 'context'> & {
  context: string | null;
  viewport: string;
  status: string;
  authorId: number;
  authorName: string | null;
  authorEmail: string;
  setterId: number | null;
  setterName: string | null;
  setterEmail: string | null;
};

function toDto(r: Row, viewer: AuthUser, replies: ReplyDto[] = []): CommentDto {
  const { authorId, authorName, authorEmail, setterId, setterName, setterEmail, viewport, status, context, ...rest } = r;
  return {
    ...rest,
    context: parseContext(context),
    viewport: normalizeViewport(viewport),
    // The column is unconstrained TEXT; anything the app did not write is a bug, not a state to invent.
    status: normalizeStatus(status),
    author: { id: authorId, name: authorName, email: authorEmail },
    mine: authorId === viewer.id,
    statusBy: setterId != null && setterEmail != null ? { id: setterId, name: setterName, email: setterEmail } : null,
    replies,
  };
}

export interface ListFilter {
  pagePath?: string;
  /** Restrict to these statuses; omitted means every status. */
  statuses?: readonly CommentStatus[];
}

export async function listComments(projectId: number, filter: ListFilter, viewer: AuthUser): Promise<CommentDto[]> {
  await getProject(projectId);
  const where = and(
    eq(schema.comments.projectId, projectId),
    filter.pagePath ? eq(schema.comments.pagePath, filter.pagePath) : undefined,
    filter.statuses ? inArray(schema.comments.status, [...filter.statuses]) : undefined,
  );
  const rows = await db
    .select(selectShape)
    .from(schema.comments)
    .innerJoin(schema.users, eq(schema.users.id, schema.comments.userId))
    .leftJoin(statusSetter, eq(statusSetter.id, schema.comments.statusBy))
    .where(where)
    .orderBy(asc(schema.comments.pagePath), asc(schema.comments.viewport), sql`${schema.comments.rectTop} asc nulls first`, asc(schema.comments.id));
  const replies = await repliesFor(rows.map((r) => r.id), viewer);
  return rows.map((r) => toDto(r, viewer, replies.get(r.id) ?? []));
}

/** One grouped query – the export header names what the status filter left out. */
export async function countByStatus(projectId: number, pagePath?: string): Promise<Record<CommentStatus, number>> {
  const rows = await db
    .select({ status: schema.comments.status, n: count() })
    .from(schema.comments)
    .where(and(eq(schema.comments.projectId, projectId), pagePath ? eq(schema.comments.pagePath, pagePath) : undefined))
    .groupBy(schema.comments.status);
  const out: Record<CommentStatus, number> = { open: 0, approved: 0, rejected: 0 };
  for (const r of rows) out[normalizeStatus(r.status)] = r.n;
  return out;
}

export async function getComment(id: number, viewer: AuthUser): Promise<CommentDto> {
  const [r] = await db
    .select(selectShape)
    .from(schema.comments)
    .innerJoin(schema.users, eq(schema.users.id, schema.comments.userId))
    .leftJoin(statusSetter, eq(statusSetter.id, schema.comments.statusBy))
    .where(eq(schema.comments.id, id));
  if (!r) throw new HttpError(404, 'Comment not found');
  return toDto(r, viewer, (await repliesFor([id], viewer)).get(id) ?? []);
}

export interface CommentInput {
  projectId: number;
  pagePath: string;
  viewport: Viewport;
  body: string;
  selector?: string | null;
  xpath?: string | null;
  textSnippet?: string | null;
  tagName?: string | null;
  rectTop?: number | null;
  /** Raw value from the client; validated and capped by `serializeContext`. */
  context?: unknown;
}

/** Normalizes a page path coming from the client: always starts with '/', has no trailing slash (except '/'), never contains the /p/{id} prefix or an origin. */
export function normalizePagePath(input: unknown): string {
  if (typeof input !== 'string') throw new HttpError(400, 'page_path is required');
  let p = input.replaceAll('\0', '').trim();
  if (/^https?:\/\//i.test(p)) {
    const u = new URL(p);
    p = u.pathname + u.search;
  }
  p = p.replace(/^\/p\/\d+(?=\/|\?|$)/, '');
  if (!p.startsWith('/')) p = '/' + p;
  // Sites answer /a and /a/ alike; keep one key. drizzle/0005_* rewrote the older rows the same way.
  p = p.replace(/^([^?]*?)\/+(?=\?|$)/, (_, head: string) => head || '/');
  return p.slice(0, 2000);
}

export async function createComment(input: CommentInput, viewer: AuthUser): Promise<CommentDto> {
  await getProject(input.projectId);
  const body = input.body.trim();
  if (!body) throw new HttpError(400, 'Comment must not be empty');
  const context = serializeContext(input.context);
  const [row] = await db
    .insert(schema.comments)
    .values({
      projectId: input.projectId,
      userId: viewer.id,
      pagePath: input.pagePath,
      viewport: input.viewport,
      body,
      selector: input.selector ?? null,
      xpath: input.xpath ?? null,
      textSnippet: input.textSnippet ?? null,
      tagName: input.tagName ?? null,
      rectTop: input.rectTop ?? null,
      context,
    })
    .returning({ id: schema.comments.id });
  return getComment(row!.id, viewer);
}

/** The author while the comment is still open, or a global admin in any state. */
async function assertCanEdit(id: number, viewer: AuthUser): Promise<CommentDto> {
  const c = await getComment(id, viewer);
  if (viewer.role === 'admin') return c;
  if (!c.mine) throw new HttpError(403, 'You can only edit your own comments');
  if (c.status !== 'open') throw new HttpError(403, 'A decided comment can no longer be edited');
  return c;
}

/**
 * The author while the comment is still open, or a project manager (admin or owner) in any state.
 * Owners may delete but not edit: removing spam is a different power from rewriting a reviewer's words.
 */
async function assertCanDelete(id: number, viewer: AuthUser): Promise<CommentDto> {
  const c = await getComment(id, viewer);
  if (c.mine && c.status === 'open') return c;
  if (await canManageProject(c.projectId, viewer)) return c;
  if (!c.mine) throw new HttpError(403, 'You can only delete your own comments');
  throw new HttpError(403, 'A decided comment can no longer be deleted');
}

function sqlNow(): string {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

export async function updateComment(id: number, body: string, viewer: AuthUser): Promise<CommentDto> {
  await assertCanEdit(id, viewer);
  const text = body.trim();
  if (!text) throw new HttpError(400, 'Comment must not be empty');
  // The condition repeats the guard, because a verdict may land between the check and this write.
  // No row hit means it did: start over and let the guard judge the current state.
  const [hit] = await db
    .update(schema.comments)
    .set({ body: text, updatedAt: sqlNow() })
    .where(and(eq(schema.comments.id, id), viewer.role === 'admin' ? undefined : eq(schema.comments.status, 'open')))
    .returning({ id: schema.comments.id });
  if (!hit) return updateComment(id, body, viewer);
  return getComment(id, viewer);
}

/**
 * Approve, reject or reopen. A manager action (admin or project owner) – deliberately NOT guarded by
 * `assertCanEdit`: the comment's own author has no say in its verdict, otherwise anyone could approve
 * their own comment straight into the approved-only export. Takes the raw value so the permission
 * check runs before validation – a reviewer learns 403, not what a valid status looks like. Setting
 * the status the comment already holds is a no-op, so `statusAt` records the decision, not the last click.
 */
export async function setStatus(id: number, rawStatus: unknown, viewer: AuthUser): Promise<CommentDto> {
  const c = await getComment(id, viewer);
  await requireProjectManager(c.projectId, viewer);
  const status = normalizeStatus(rawStatus);
  if (c.status === status) return c;
  await db
    .update(schema.comments)
    .set(status === 'open' ? { status, statusAt: null, statusBy: null } : { status, statusAt: sqlNow(), statusBy: viewer.id })
    .where(and(eq(schema.comments.id, id), ne(schema.comments.status, status)));
  return getComment(id, viewer);
}

export async function deleteComment(id: number, viewer: AuthUser): Promise<void> {
  const c = await assertCanDelete(id, viewer);
  // Deletes the comment only in the state the guard judged; see `updateComment`.
  const [hit] = await db
    .delete(schema.comments)
    .where(and(eq(schema.comments.id, id), eq(schema.comments.status, c.status)))
    .returning({ id: schema.comments.id });
  if (!hit) return deleteComment(id, viewer);
}
