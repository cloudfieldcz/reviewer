import { describe, expect, it } from 'vitest';
import './helpers/db';
import { normalizePagePath } from '~/lib/comments';
import { idParam, str } from '~/lib/http';

// Values SQLite stored or simply did not find, and Postgres answers with an error (a 500).
describe('input Postgres cannot hold', () => {
  it('idParam refuses an id outside the integer column', () => {
    expect(idParam('2147483647')).toBe(2147483647);
    for (const bad of ['2147483648', '1e30', '0', '-1', '1.5', 'x', undefined]) {
      expect(() => idParam(bad)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });

  it('text loses its NUL characters', () => {
    expect(str('a\0b')).toBe('ab');
    expect(normalizePagePath('/a\0b')).toBe('/ab');
  });
});
