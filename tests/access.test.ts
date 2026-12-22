import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '~/lib/auth';
import './helpers/db';

const { db, schema } = await import('~/lib/db');
const { canManageProject, listOwners, managedProjects, projectAccess, requireProjectManager, setOwners } = await import('~/lib/access');

const anna: AuthUser = { id: 1, oid: 'oid-1', email: 'anna@example.com', name: 'Anna', role: 'user' };
const bob: AuthUser = { id: 2, oid: 'oid-2', email: 'bob@example.com', name: 'Bob', role: 'user' };
const root: AuthUser = { id: 3, oid: 'oid-3', email: 'root@example.com', name: 'Root', role: 'admin' };

beforeEach(async () => {
  await db.delete(schema.projectOwners);
  await db.delete(schema.projects);
  await db.delete(schema.users);
  for (const u of [anna, bob, root]) await db.insert(schema.users).values({ id: u.id, oid: u.oid, email: u.email, name: u.name, role: u.role });
  await db.insert(schema.projects).values({ id: 1, name: 'one', baseUrl: 'https://one.example.com', createdBy: root.id });
  await db.insert(schema.projects).values({ id: 2, name: 'two', baseUrl: 'https://two.example.com', createdBy: root.id });
});

describe('projectAccess', () => {
  it('is admin for a global admin with no membership row', async () => {
    expect(await projectAccess(1, root)).toBe('admin');
    expect(await canManageProject(1, root)).toBe(true);
  });

  it('is owner only on the projects the user owns, reviewer elsewhere', async () => {
    await setOwners(1, [anna.id], root);
    expect(await projectAccess(1, anna)).toBe('owner');
    expect(await projectAccess(2, anna)).toBe('reviewer');
    expect(await projectAccess(1, bob)).toBe('reviewer');
  });

  it('ignores the cached users.role – only the request role counts', async () => {
    await db.update(schema.users).set({ role: 'admin' }).where(eq(schema.users.id, bob.id));
    expect(await projectAccess(1, bob)).toBe('reviewer');
  });

  it('requireProjectManager throws 403 for a reviewer and passes for owner and admin', async () => {
    await setOwners(1, [anna.id], root);
    await expect(requireProjectManager(1, bob)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(requireProjectManager(2, anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(requireProjectManager(1, anna)).resolves.toBeUndefined();
    await expect(requireProjectManager(2, root)).resolves.toBeUndefined();
  });
});

describe('managedProjects', () => {
  it("returns 'all' for an admin and an explicit Set otherwise – an empty Set for a plain reviewer", async () => {
    await setOwners(1, [anna.id], root);
    expect(await managedProjects(root)).toBe('all');
    expect(await managedProjects(anna)).toEqual(new Set([1]));
    expect(await managedProjects(bob)).toEqual(new Set());
  });
});

describe('setOwners', () => {
  it('replaces the set and is idempotent', async () => {
    expect((await setOwners(1, [anna.id, bob.id], root)).map((o) => o.id).sort()).toEqual([1, 2]);
    expect((await setOwners(1, [bob.id], root)).map((o) => o.id)).toEqual([2]);
    expect((await setOwners(1, [bob.id], root)).map((o) => o.id)).toEqual([2]);
    expect(await setOwners(1, [], root)).toEqual([]);
  });

  it('preserves added_at for unchanged rows', async () => {
    await setOwners(1, [anna.id], root);
    await db.update(schema.projectOwners).set({ addedAt: '2020-01-01 00:00:00' }).where(eq(schema.projectOwners.userId, anna.id));
    const after = await setOwners(1, [anna.id, bob.id], root);
    expect(after.find((o) => o.id === anna.id)?.addedAt).toBe('2020-01-01 00:00:00');
  });

  it('rejects an unknown id with 400 and leaves the set intact', async () => {
    await setOwners(1, [anna.id], root);
    await expect(setOwners(1, [anna.id, 999], root)).rejects.toThrow(expect.objectContaining({ status: 400 }));
    expect((await listOwners(1)).map((o) => o.id)).toEqual([anna.id]);
  });

  it('rejects malformed input with 400', async () => {
    for (const bad of ['1', [1.5], ['1'], [-1], [0], null, { userIds: [1] }]) {
      await expect(setOwners(1, bad, root)).rejects.toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  it('dedupes ids', async () => {
    expect(await setOwners(1, [anna.id, anna.id], root)).toHaveLength(1);
  });

  it('refuses a non-admin caller even though routes also guard it', async () => {
    await expect(setOwners(1, [bob.id], anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    expect(await listOwners(1)).toEqual([]);
  });

  it('leaves one of the two sets, never a mix, when two admins save at once', async () => {
    await Promise.all([setOwners(1, [anna.id, bob.id], root), setOwners(1, [bob.id, root.id], root)]);
    const ids = (await listOwners(1)).map((o) => o.id).sort();
    expect([[1, 2], [2, 3]]).toContainEqual(ids);
  });

  it('records who granted the ownership', async () => {
    await setOwners(1, [anna.id], root);
    expect((await db.select().from(schema.projectOwners))[0]?.addedBy).toBe(root.id);
  });
});

describe('cascades', () => {
  it('deleting a project removes its owner rows', async () => {
    await setOwners(1, [anna.id], root);
    await db.delete(schema.projects).where(eq(schema.projects.id, 1));
    expect(await db.select().from(schema.projectOwners)).toEqual([]);
  });

  it('deleting a user removes their ownerships', async () => {
    await setOwners(1, [anna.id, bob.id], root);
    await db.delete(schema.users).where(eq(schema.users.id, anna.id));
    expect((await listOwners(1)).map((o) => o.id)).toEqual([bob.id]);
  });
});
