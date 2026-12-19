import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectStore } from './ProjectStore';

process.env.MSL_HOME = mkdtempSync(join(tmpdir(), 'msl-store-'));

describe('ProjectStore ids', () => {
  it('uses ids from create()', () => {
    const store = new ProjectStore();
    const p = store.create('My Castle', '1.21.1');
    expect(store.exists(p.id)).toBe(true);
    expect(store.get(p.id).name).toBe('My Castle');
  });

  it('refuses an id that could leave the projects folder', () => {
    const store = new ProjectStore();
    for (const id of ['..', '../x', '../../Documents', 'a/b', '', 'Upper', 'a b']) {
      expect(() => store.exists(id), id).toThrow(/Invalid project id/);
      expect(() => store.remove(id), id).toThrow(/Invalid project id/);
    }
  });
});
