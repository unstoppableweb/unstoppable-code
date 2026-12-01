/**
 * @jest-environment node
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ENV_SETTINGS, ENV_SETTING_PATTERNS, findSetting } from '../env-schema';

describe('secret-file map', () => {
  it('matches the schema in both directions', () => {
    const script = join(__dirname, '../../../../docker/database-url.mjs');
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(script)}); process.stdout.write(JSON.stringify([...new Set(m.SECRET_FILE_ENV.values())]));`,
      ],
      { encoding: 'utf8' },
    );
    expect(result.status).toBe(0);
    const parsed: unknown = JSON.parse(result.stdout);
    const targets = new Set(
      Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [],
    );
    expect(targets.size).toBeGreaterThan(0);
    for (const target of targets) {
      expect({ target, secretFile: findSetting(target)?.secretFile }).toEqual({
        target,
        secretFile: true,
      });
    }
    const declared = Object.entries(ENV_SETTINGS)
      .filter(([, definition]) => definition.secretFile)
      .map(([name]) => name);
    for (const name of declared) {
      expect({ name, mapped: targets.has(name) }).toEqual({
        name,
        mapped: true,
      });
    }
    for (const pattern of ENV_SETTING_PATTERNS.filter(
      (entry) => entry.secretFile,
    )) {
      expect([...targets].some((target) => pattern.pattern.test(target))).toBe(
        true,
      );
    }
  });
});
