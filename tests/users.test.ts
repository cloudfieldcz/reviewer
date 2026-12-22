import { beforeEach, describe, expect, it } from 'vitest';
import './helpers/db';

const { db, schema } = await import('~/lib/db');
const { authenticate, upsertUser } = await import('~/lib/auth');

const anna = { oid: 'oid-1', email: 'anna@example.com', name: 'Anna', role: 'user' as const };

beforeEach(async () => {
  await db.delete(schema.users);
});

describe('upsertUser', () => {
  it('creates one row when a new user’s first requests arrive together', async () => {
    const rows = await Promise.all([upsertUser(anna), upsertUser(anna), upsertUser(anna)]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(1);
    expect(await db.select().from(schema.users)).toHaveLength(1);
  });

  it('writes a changed role and leaves an unchanged fresh row alone', async () => {
    const first = await upsertUser(anna);
    expect(await upsertUser(anna)).toEqual(first);
    expect(await upsertUser({ ...anna, role: 'admin' })).toMatchObject({ id: first.id, role: 'admin' });
  });

  it('refreshes last_seen_at once it is over a minute old', async () => {
    await db.insert(schema.users).values({ ...anna, lastSeenAt: '2020-01-01 00:00:00' });
    const { lastSeenAt } = await upsertUser(anna);
    expect(lastSeenAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(Math.abs(Date.now() - Date.parse(lastSeenAt.replace(' ', 'T') + 'Z'))).toBeLessThan(5_000);
  });

  it('stamps new rows in UTC, in the format the API promises', async () => {
    const { createdAt } = await upsertUser(anna);
    expect(createdAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(Math.abs(Date.now() - Date.parse(createdAt.replace(' ', 'T') + 'Z'))).toBeLessThan(5_000);
  });
});

describe('authenticate', () => {
  it('resolves the header identity to its row', async () => {
    const headers = new Headers({ 'x-forwarded-user': 'oid-1', 'x-forwarded-email': 'anna@example.com', 'x-forwarded-groups': 'USER' });
    const result = await authenticate(headers);
    const [row] = await db.select().from(schema.users);
    expect(result).toMatchObject({ user: { id: row!.id, role: 'user' } });
  });
});
