import {
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readPluginCatalogStateAsync } from '@canopy/execution-engine/node/plugins/catalog-read-health';

const MODIFIED_AT = new Date('2026-12-01T00:00:00.000Z');

const catalog = (version: 1 | 2, lastRefreshed: string): string =>
  JSON.stringify({ version, lastRefreshed, marketplaces: [] });

export function registerPluginCatalogReuseSuite(): void {
  describe('the plugin catalog state check reuses only identical content (CAN-9913)', () => {
    let root = '';
    let file = '';

    const save = (content: string): void => {
      writeFileSync(file, content);
      utimesSync(file, MODIFIED_AT, MODIFIED_AT);
    };
    const check = async (): Promise<{ state: string; decodes: number }> => {
      const parse = jest.spyOn(JSON, 'parse');
      try {
        const result = await readPluginCatalogStateAsync(file);
        const decodes = parse.mock.calls.filter(([text]) =>
          String(text).includes('"lastRefreshed"'),
        ).length;
        return { state: result.recovered ?? result.state, decodes };
      } finally {
        parse.mockRestore();
      }
    };

    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), 'plugin-catalog-reuse-'));
      file = join(root, 'plugins-cache.json');
      save(catalog(2, 'first'));
      expect(await check()).toEqual({ state: 'valid', decodes: 1 });
    });

    afterEach(() => {
      rmSync(root, { recursive: true, force: true });
    });

    it('does not decode an unchanged file again', async () => {
      expect(await check()).toEqual({ state: 'valid', decodes: 0 });
      expect(await check()).toEqual({ state: 'valid', decodes: 0 });
    });

    it.each([
      ['different valid content', catalog(2, 'other'), 'valid'],
      ['a legacy catalog', catalog(1, 'first'), 'legacy'],
    ])(
      'decodes %s of the same size and modification time',
      async (_name, content, state) => {
        const before = statSync(file);
        save(content);
        const after = statSync(file);
        expect(after.size).toBe(before.size);
        expect(after.mtimeMs).toBe(before.mtimeMs);

        expect(await check()).toEqual({ state, decodes: 1 });
        expect(await check()).toEqual({ state, decodes: 0 });
      },
    );

    it('reports a damaged file at every check until it is repaired', async () => {
      save(catalog(2, 'first').replace(/\}$/, ' '));
      expect(await check()).toEqual({ state: 'damaged', decodes: 1 });
      expect(await check()).toEqual({ state: 'damaged', decodes: 1 });

      save(catalog(2, 'first'));
      expect(await check()).toEqual({ state: 'valid', decodes: 0 });
    });

    it('reports a removed file as absent', async () => {
      rmSync(file);
      expect(await check()).toEqual({ state: 'absent', decodes: 0 });
    });
  });
}
