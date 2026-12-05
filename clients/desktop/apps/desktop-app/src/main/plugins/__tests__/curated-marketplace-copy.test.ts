import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isCuratedMarketplaceCopyRoot } from '../curated-marketplace-copy';

/**
 * Two app copies of one brand (for example stable at `~/.canopy` and Internal
 * at `~/.unstoppable-code-internal`) share Claude Code's registry and the
 * curated marketplace name. A registration pointing at the other copy's
 * curated root is the curated marketplace; a user-added marketplace that only
 * reuses the name is not.
 */
const CURATED = 'unstoppable-code-curated';

describe('isCuratedMarketplaceCopyRoot', () => {
  let home: string;
  let ownRoot: string;
  let copyRoot: string;
  const curated = (): { marketplaceName: string; ownRoot: string } => ({
    marketplaceName: CURATED,
    ownRoot,
  });

  function writeManifest(root: string, manifest: unknown): void {
    fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '.claude-plugin', 'marketplace.json'),
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
    );
  }

  const generated = {
    name: CURATED,
    version: '1.0.0',
    description: 'Curated plugin marketplace for Unstoppable Code.',
    metadata: {
      description: 'Curated plugins synced from the Unstoppable Code catalog.',
    },
    owner: { name: 'Unstoppable Code' },
    plugins: [],
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'curated-copy-'));
    ownRoot = path.join(
      home,
      '.unstoppable-code-internal',
      'curated-plugins',
      'marketplace',
    );
    copyRoot = path.join(home, '.canopy', 'curated-plugins', 'marketplace');
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("recognises another app copy's generated curated marketplace", async () => {
    writeManifest(copyRoot, generated);
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(true);
  });

  it("is not this app's own curated root", async () => {
    writeManifest(ownRoot, generated);
    expect(await isCuratedMarketplaceCopyRoot(ownRoot, curated())).toBe(false);
  });

  it('rejects a same-named marketplace whose manifest the sync engine did not generate', async () => {
    writeManifest(copyRoot, { name: CURATED, plugins: [] });
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(false);
    writeManifest(copyRoot, { ...generated, owner: 'someone' });
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(false);
    writeManifest(copyRoot, { ...generated, name: 'other-curated' });
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(false);
  });

  it('rejects the generated manifest outside the curated layout', async () => {
    const elsewhere = path.join(home, 'projects', 'my-marketplace');
    writeManifest(elsewhere, generated);
    expect(await isCuratedMarketplaceCopyRoot(elsewhere, curated())).toBe(
      false,
    );
  });

  it('fails closed for a missing, unreadable or relative root', async () => {
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(false);
    writeManifest(copyRoot, '{not json');
    expect(await isCuratedMarketplaceCopyRoot(copyRoot, curated())).toBe(false);
    expect(
      await isCuratedMarketplaceCopyRoot(
        'curated-plugins/marketplace',
        curated(),
      ),
    ).toBe(false);
    expect(await isCuratedMarketplaceCopyRoot(undefined, curated())).toBe(
      false,
    );
  });
});
