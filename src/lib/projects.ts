import { count, desc, eq, sql } from 'drizzle-orm';
import { managedProjects } from './access';
import type { AuthUser } from './auth';
import { db, schema } from './db';
import type { Project } from './db/schema';
import { HttpError } from './http';
import { deleteSite } from './sites';
import { fetchTarget } from './proxy/fetch';
import { assertPublicHost, normalizeBaseUrl } from './url';

export interface ProjectTile {
  id: number;
  name: string;
  baseUrl: string;
  kind: string;
  createdAt: string;
  commentCount: number;
  lastCommentAt: string | null;
  /** Rendering hint for the tile; the API routes decide for real. */
  canManage: boolean;
}

export async function listProjects(viewer: AuthUser): Promise<ProjectTile[]> {
  // Aggregate over a join instead of correlated subqueries: inside a subquery drizzle renders
  // `schema.projects.id` as a bare `"id"`, which the database would resolve against `comments` instead.
  // `project_owners` is NOT joined here – a second join would fan `commentCount` out by the owner
  // count. One indexed query, then `canManage` in memory.
  const managed = await managedProjects(viewer);
  const lastCommentAt = sql<string | null>`max(${schema.comments.createdAt})`;
  const rows = await db
    .select({
      id: schema.projects.id,
      name: schema.projects.name,
      baseUrl: schema.projects.baseUrl,
      kind: schema.projects.kind,
      createdAt: schema.projects.createdAt,
      commentCount: count(schema.comments.id),
      lastCommentAt,
    })
    .from(schema.projects)
    .leftJoin(schema.comments, eq(schema.comments.projectId, schema.projects.id))
    .groupBy(schema.projects.id)
    // Most recently touched project first – that is the one people come back to.
    .orderBy(desc(sql`coalesce(${lastCommentAt}, ${schema.projects.createdAt})`));
  return rows.map((r) => ({ ...r, canManage: managed === 'all' || managed.has(r.id) }));
}

export async function getProject(id: number): Promise<Project> {
  const [p] = await db.select().from(schema.projects).where(eq(schema.projects.id, id));
  if (!p) throw new HttpError(404, 'Project not found');
  return p;
}

export interface ProjectInput {
  name: string;
  baseUrl: string;
  /** 'url' (default) or 'static' – an uploaded site, which has no base URL. */
  kind: 'url' | 'static';
  /** Offer the iPhone 15 viewport on the review screen (default on). */
  phoneView: boolean;
}

async function validateInput(input: Partial<ProjectInput>, partial = false): Promise<Partial<ProjectInput>> {
  const out: Partial<ProjectInput> = {};
  if (input.name !== undefined || !partial) {
    const name = (input.name ?? '').trim();
    if (!name) throw new HttpError(400, 'Name is required');
    out.name = name.slice(0, 200);
  }
  if (input.phoneView !== undefined) out.phoneView = input.phoneView;
  if (input.kind === 'static') {
    out.kind = 'static';
    out.baseUrl = '';
    return out;
  }
  if (input.baseUrl !== undefined || !partial) {
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(input.baseUrl ?? '');
      await assertPublicHost(baseUrl);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    out.baseUrl = baseUrl;
  }
  return out;
}

export async function createProject(input: Partial<ProjectInput>, userId: number): Promise<Project> {
  const v = (await validateInput({ ...input, kind: input.kind === 'static' ? 'static' : 'url' })) as ProjectInput;
  const [row] = await db.insert(schema.projects).values({ ...v, createdBy: userId }).returning();
  return row!;
}

export async function markSiteUploaded(id: number): Promise<Project> {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const [row] = await db.update(schema.projects).set({ siteUploadedAt: now }).where(eq(schema.projects.id, id)).returning();
  if (!row) throw new HttpError(404, 'Project not found');
  return row;
}

export async function updateProject(id: number, input: Partial<ProjectInput>): Promise<Project> {
  const current = await getProject(id);
  // The kind is fixed at creation; a static project has no address to change.
  const v = await validateInput(current.kind === 'static' ? { name: input.name, phoneView: input.phoneView } : { ...input, kind: undefined }, true);
  if (Object.keys(v).length === 0) throw new HttpError(400, 'Nothing to update');
  // `validateInput` awaits a DNS lookup, so the row may be gone by the time we write.
  const [row] = await db.update(schema.projects).set(v).where(eq(schema.projects.id, id)).returning();
  if (!row) throw new HttpError(404, 'Project not found');
  return row;
}

export async function deleteProject(id: number): Promise<void> {
  await getProject(id);
  await db.delete(schema.projects).where(eq(schema.projects.id, id));
  await deleteSite(id);
}

/** Quick reachability check used by the "new project" form: does the URL answer with HTML? */
export async function probeUrl(rawUrl: string): Promise<{ ok: boolean; status?: number; title?: string; error?: string }> {
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(rawUrl);
    await assertPublicHost(baseUrl);
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  try {
    const res = await fetchTarget(baseUrl + '/', { redirect: 'follow' });
    const ct = res.headers.get('content-type') ?? '';
    if (!ct.includes('text/html')) return { ok: false, status: res.status, error: `Response is not HTML (${ct || 'no content-type'})` };
    const html = await res.text();
    const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim();
    return { ok: res.ok, status: res.status, title };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
