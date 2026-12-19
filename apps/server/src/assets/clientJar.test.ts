import { describe, expect, it } from 'vitest';
import { checkVersion } from './clientJar';

describe('checkVersion', () => {
  it('accepts Minecraft versions', () => {
    for (const v of ['1.8.9', '1.21.1', '26.1', '24w14a', '1.14_combat-0', '1.21.5-rc1']) {
      expect(checkVersion(v)).toBe(v);
    }
  });

  it('refuses text that could leave the folder or is not a version', () => {
    for (const v of ['../x', '..', 'a/b', 'a\\b', '', '.hidden', '1.21/../../x', 'a b']) {
      expect(() => checkVersion(v), v).toThrow(/Invalid Minecraft version/);
    }
  });
});
