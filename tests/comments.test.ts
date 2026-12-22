import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '~/lib/auth';
import './helpers/db';

const { db, schema } = await import('~/lib/db');
const { countByStatus, createComment, deleteComment, getComment, listComments, normalizePagePath, normalizeStatus, setStatus, updateComment } = await import('~/lib/comments');
const { createReply, deleteReply, updateReply } = await import('~/lib/replies');
const { setOwners } = await import('~/lib/access');

const anna: AuthUser = { id: 1, oid: 'oid-1', email: 'anna@example.com', name: 'Anna', role: 'user' };
const bob: AuthUser = { id: 2, oid: 'oid-2', email: 'bob@example.com', name: 'Bob', role: 'user' };
const root: AuthUser = { id: 3, oid: 'oid-3', email: 'root@example.com', name: 'Root', role: 'admin' };
/** Owner of project 1 only – a plain `user` role, rights come from `project_owners`. */
const olga: AuthUser = { id: 4, oid: 'oid-4', email: 'olga@example.com', name: 'Olga', role: 'user' };

beforeEach(async () => {
  await db.delete(schema.projectOwners);
  await db.delete(schema.commentReplies);
  await db.delete(schema.comments);
  await db.delete(schema.projects);
  await db.delete(schema.users);
  for (const u of [anna, bob, root, olga]) {
    await db.insert(schema.users).values({ id: u.id, oid: u.oid, email: u.email, name: u.name, role: u.role });
  }
  await db.insert(schema.projects).values({ id: 1, name: 'site', baseUrl: 'https://site.example.com', createdBy: anna.id });
  await db.insert(schema.projects).values({ id: 2, name: 'other', baseUrl: 'https://other.example.com', createdBy: anna.id });
  await setOwners(1, [olga.id], root);
});

const comment = (author: AuthUser, body = 'fix this') =>
  createComment({ projectId: 1, pagePath: '/', viewport: 'desktop', body }, author);

describe('replies', () => {
  it('lets any user reply to someone else’s comment', async () => {
    const c = await comment(anna);
    const r = await createReply(c.id, 'agreed', bob);
    expect(r.body).toBe('agreed');
    expect(r.author.email).toBe(bob.email);
    expect((await getComment(c.id, anna)).replies).toHaveLength(1);
  });

  it('marks replies written by the viewer as mine', async () => {
    const c = await comment(anna);
    await createReply(c.id, 'from bob', bob);
    expect((await getComment(c.id, bob)).replies[0]!.mine).toBe(true);
    expect((await getComment(c.id, anna)).replies[0]!.mine).toBe(false);
  });

  it('returns replies oldest first', async () => {
    const c = await comment(anna);
    await createReply(c.id, 'first', bob);
    await createReply(c.id, 'second', anna);
    expect((await getComment(c.id, anna)).replies.map((r) => r.body)).toEqual(['first', 'second']);
  });

  it('attaches replies to the right comment when listing a page', async () => {
    const a = await comment(anna, 'one');
    const b = await comment(bob, 'two');
    await createReply(a.id, 'on one', bob);
    await createReply(b.id, 'on two', anna);
    await createReply(b.id, 'also on two', anna);
    const byBody = Object.fromEntries((await listComments(1, { pagePath: '/' }, anna)).map((c) => [c.body, c.replies.map((r) => r.body)]));
    expect(byBody.one).toEqual(['on one']);
    expect(byBody.two).toEqual(['on two', 'also on two']);
  });

  it('rejects an empty reply', async () => {
    const c = await comment(anna);
    await expect(createReply(c.id, '   ', bob)).rejects.toThrow(/empty/i);
  });

  it('404s on a reply to a comment that does not exist', async () => {
    await expect(createReply(999, 'hello', bob)).rejects.toThrow(/not found/i);
  });

  it('lets only the reply author or a project manager edit and delete it', async () => {
    const c = await comment(anna);
    const r = await createReply(c.id, 'mine', bob);
    await expect(updateReply(r.id, 'edited', anna)).rejects.toThrow(/own/i);
    await expect(deleteReply(r.id, anna)).rejects.toThrow(/own/i);
    expect((await updateReply(r.id, 'edited', bob)).body).toBe('edited');
    await deleteReply(r.id, root);
    expect((await getComment(c.id, anna)).replies).toHaveLength(0);
  });

  it('lets the project owner delete someone else’s reply; an owner of another project cannot', async () => {
    const c = await comment(anna);
    const r = await createReply(c.id, 'spam', bob);
    const elsewhere = await createComment({ projectId: 2, pagePath: '/', viewport: 'desktop', body: 'x' }, anna);
    const r2 = await createReply(elsewhere.id, 'spam', bob);
    await expect(deleteReply(r2.id, olga)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await deleteReply(r.id, olga);
    expect((await getComment(c.id, anna)).replies).toHaveLength(0);
  });

  it('lets a reply author edit their reply whatever the comment status', async () => {
    const c = await comment(anna);
    const r = await createReply(c.id, 'first', bob);
    await setStatus(c.id, 'rejected', olga);
    expect((await updateReply(r.id, 'second', bob)).body).toBe('second');
  });

  it('keeps replies when the comment is decided, drops them when the comment is deleted', async () => {
    const c = await comment(anna);
    await createReply(c.id, 'still here', bob);
    await setStatus(c.id, 'approved', root);
    expect((await getComment(c.id, anna)).replies).toHaveLength(1);
    await db.delete(schema.comments).where(eq(schema.comments.id, c.id));
    expect(await db.select().from(schema.commentReplies)).toHaveLength(0);
  });
});

describe('normalizePagePath', () => {
  it('drops the trailing slash so /a and /a/ share comments', () => {
    expect(normalizePagePath('/sluzby/bezpecnost/')).toBe('/sluzby/bezpecnost');
    expect(normalizePagePath('/sluzby/bezpecnost')).toBe('/sluzby/bezpecnost');
    expect(normalizePagePath('/a//?q=/x/')).toBe('/a?q=/x/');
    expect(normalizePagePath('/p/1/a/')).toBe('/a');
  });

  it('keeps the root', () => {
    expect(normalizePagePath('/')).toBe('/');
    expect(normalizePagePath('//')).toBe('/');
    expect(normalizePagePath('/?q=1')).toBe('/?q=1');
    expect(normalizePagePath('')).toBe('/');
  });
});

describe('normalizeStatus', () => {
  it('accepts exactly the three statuses', () => {
    expect(normalizeStatus('open')).toBe('open');
    expect(normalizeStatus('approved')).toBe('approved');
    expect(normalizeStatus('rejected')).toBe('rejected');
  });

  it('throws 400 instead of coercing – a typo must not silently reopen a decided comment', () => {
    for (const bad of ['aproved', 'resolved', '', null, undefined, true, 1, 'OPEN']) {
      expect(() => normalizeStatus(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});

describe('status', () => {
  it('starts open with no decider', async () => {
    const c = await comment(anna);
    expect(c.status).toBe('open');
    expect(c.statusAt).toBeNull();
    expect(c.statusBy).toBeNull();
  });

  it('lets an admin approve, records who and when, and reopen clears both', async () => {
    const c = await comment(anna);
    const approved = await setStatus(c.id, 'approved', root);
    expect(approved.status).toBe('approved');
    expect(approved.statusAt).not.toBeNull();
    expect(approved.statusBy?.email).toBe(root.email);
    const reopened = await setStatus(c.id, 'open', root);
    expect(reopened.status).toBe('open');
    expect(reopened.statusAt).toBeNull();
    expect(reopened.statusBy).toBeNull();
  });

  it('lets an admin reject', async () => {
    const c = await comment(anna);
    expect((await setStatus(c.id, 'rejected', root)).status).toBe('rejected');
  });

  it('refuses the comment author – nobody approves their own comment into the export', async () => {
    const c = await comment(anna);
    await expect(setStatus(c.id, 'approved', anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    expect((await getComment(c.id, anna)).status).toBe('open');
  });

  it('refuses an unrelated non-admin user', async () => {
    const c = await comment(anna);
    await expect(setStatus(c.id, 'rejected', bob)).rejects.toThrow(expect.objectContaining({ status: 403 }));
  });

  it('lets the project owner reject; an owner of a different project gets 403', async () => {
    const c = await comment(anna);
    const elsewhere = await createComment({ projectId: 2, pagePath: '/', viewport: 'desktop', body: 'x' }, anna);
    await expect(setStatus(elsewhere.id, 'rejected', olga)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    const rejected = await setStatus(c.id, 'rejected', olga);
    expect(rejected.status).toBe('rejected');
    expect(rejected.statusBy?.email).toBe(olga.email);
  });

  it('checks the permission before the value – a reviewer with a typo gets 403, a manager 400', async () => {
    const c = await comment(anna);
    await expect(setStatus(c.id, 'aproved', anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(setStatus(c.id, 'aproved', olga)).rejects.toThrow(expect.objectContaining({ status: 400 }));
    expect((await getComment(c.id, anna)).status).toBe('open');
  });

  it('is a no-op when the status is already the requested one – statusAt records the decision, not the last click', async () => {
    const c = await comment(anna);
    await db.update(schema.comments).set({ status: 'approved', statusAt: '2026-01-01 00:00:00', statusBy: root.id }).where(eq(schema.comments.id, c.id));
    const again = await setStatus(c.id, 'approved', root);
    expect(again.statusAt).toBe('2026-01-01 00:00:00');
  });

  it('carries the decider on the listed comment', async () => {
    const c = await comment(anna);
    await setStatus(c.id, 'approved', root);
    const listed = (await listComments(1, { pagePath: '/' }, bob))[0]!;
    expect(listed.statusBy?.name).toBe('Root');
    expect(listed.status).toBe('approved');
  });

  it('keeps the verdict when the decider is deleted', async () => {
    const c = await comment(anna);
    await setStatus(c.id, 'approved', root);
    await db.delete(schema.users).where(eq(schema.users.id, root.id));
    const after = await getComment(c.id, anna);
    expect(after.status).toBe('approved');
    expect(after.statusBy).toBeNull();
  });

  it('does not touch the body', async () => {
    const c = await comment(anna);
    expect((await setStatus(c.id, 'approved', root)).body).toBe('fix this');
  });
});

describe('editing and deleting under a verdict', () => {
  it('lets the author edit and delete their own comment while open', async () => {
    const c = await comment(anna);
    expect((await updateComment(c.id, 'edited', anna)).body).toBe('edited');
    await deleteComment(c.id, anna);
    await expect(getComment(c.id, anna)).rejects.toThrow(/not found/i);
  });

  it('refuses the author both once the comment is decided', async () => {
    const c = await comment(anna);
    await setStatus(c.id, 'approved', root);
    await expect(updateComment(c.id, 'rewritten', anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(deleteComment(c.id, anna)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    expect((await getComment(c.id, anna)).body).toBe('fix this');
  });

  it('refuses a stranger in any state', async () => {
    const c = await comment(anna);
    await expect(updateComment(c.id, 'x', bob)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(deleteComment(c.id, bob)).rejects.toThrow(expect.objectContaining({ status: 403 }));
  });

  it('lets the owner delete someone else’s comment and their own decided one, but edit neither', async () => {
    const theirs = await comment(anna);
    const own = await comment(olga, 'my own');
    await setStatus(own.id, 'approved', root);
    await expect(updateComment(theirs.id, 'x', olga)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await expect(updateComment(own.id, 'x', olga)).rejects.toThrow(expect.objectContaining({ status: 403 }));
    await deleteComment(theirs.id, olga);
    await deleteComment(own.id, olga);
    expect(await listComments(1, {}, olga)).toHaveLength(0);
  });

  it('holds the owner to the open-only rule on another project, where they are a plain reviewer', async () => {
    const c = await createComment({ projectId: 2, pagePath: '/', viewport: 'desktop', body: 'x' }, olga);
    await setStatus(c.id, 'approved', root);
    await expect(deleteComment(c.id, olga)).rejects.toThrow(expect.objectContaining({ status: 403 }));
  });

  it('lets an admin edit and delete in any state', async () => {
    const c = await comment(anna);
    await setStatus(c.id, 'rejected', root);
    expect((await updateComment(c.id, 'admin edit', root)).body).toBe('admin edit');
    await deleteComment(c.id, root);
    await expect(getComment(c.id, anna)).rejects.toThrow(/not found/i);
  });
});

describe('listing by status', () => {
  it('filters in the query and counts every status for the header', async () => {
    const a = await comment(anna, 'a');
    const b = await comment(anna, 'b');
    await comment(bob, 'c');
    await setStatus(a.id, 'approved', root);
    await setStatus(b.id, 'rejected', root);
    expect((await listComments(1, { statuses: ['approved'] }, anna)).map((c) => c.body)).toEqual(['a']);
    expect((await listComments(1, { statuses: ['approved', 'rejected'] }, anna)).map((c) => c.body).sort()).toEqual(['a', 'b']);
    expect(await listComments(1, {}, anna)).toHaveLength(3);
    expect(await countByStatus(1)).toEqual({ open: 1, approved: 1, rejected: 1 });
    expect(await countByStatus(1, '/nowhere')).toEqual({ open: 0, approved: 0, rejected: 0 });
  });
});

describe('ordering', () => {
  it('lists a comment without a position before the positioned ones', async () => {
    await createComment({ projectId: 1, pagePath: '/', viewport: 'desktop', body: 'low', rectTop: 900.5 }, anna);
    await createComment({ projectId: 1, pagePath: '/', viewport: 'desktop', body: 'high', rectTop: 10 }, anna);
    await comment(anna, 'nowhere');
    expect((await listComments(1, {}, anna)).map((c) => c.body)).toEqual(['nowhere', 'high', 'low']);
  });
});

// Every guard reads first and writes later, so a verdict can land in between. The queries of two
// calls started together alternate, which puts the first call's write before the second one's.
describe('a verdict that lands between the check and the write', () => {
  it('stops the author from rewriting the comment', async () => {
    const c = await comment(anna);
    const [, edit] = await Promise.allSettled([setStatus(c.id, 'approved', root), updateComment(c.id, 'sneaky', anna)]);
    expect(edit).toMatchObject({ status: 'rejected', reason: { status: 403 } });
    expect(await getComment(c.id, anna)).toMatchObject({ body: 'fix this', status: 'approved' });
  });

  it('stops the author from deleting the comment', async () => {
    const c = await comment(anna);
    const [, removal] = await Promise.allSettled([setStatus(c.id, 'approved', root), deleteComment(c.id, anna)]);
    expect(removal).toMatchObject({ status: 'rejected', reason: { status: 403 } });
    expect((await getComment(c.id, anna)).status).toBe('approved');
  });

  it('keeps the first decider when two managers give the same verdict', async () => {
    const c = await comment(anna);
    await Promise.all([setStatus(c.id, 'approved', root), setStatus(c.id, 'approved', { ...bob, role: 'admin' })]);
    expect((await getComment(c.id, anna)).statusBy?.email).toBe(root.email);
  });
});
