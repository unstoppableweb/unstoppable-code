import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readClaudeInstalledItemState } from '../plugin-service';

type Marketplace = Parameters<typeof readClaudeInstalledItemState>[0];

/**
 * A signed-in catalog lists the curated marketplace twice: the cloud entry,
 * which Claude Code registered under the curated manifest name, and a
 * Codex-only entry whose id is that same name. A user-scoped Claude install
 * keyed by the manifest name belongs to the registered entry alone.
 */
const CURATED = 'unstoppable-code-curated';

function marketplace(
  id: string,
  providerStatus: Record<string, unknown>,
): Marketplace {
  const value: unknown = {
    id,
    name: 'Unstoppable Code Curated Marketplace',
    plugins: [{ name: 'short-answers', facets: {} }],
    providerStatus,
  };
  return value as Marketplace;
}

describe('readClaudeInstalledItemState', () => {
  let configDir: string;
  const previous = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-owner-'));
    fs.mkdirSync(path.join(configDir, 'plugins'));
    fs.writeFileSync(
      path.join(configDir, 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: { [`short-answers@${CURATED}`]: [{ scope: 'user' }] },
      }),
    );
    fs.writeFileSync(path.join(configDir, 'settings.json'), '{}');
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  const cloud = marketplace('curated/cloud', {
    claude: { marketplaceName: CURATED },
    codex: {},
  });
  const codexOnly = marketplace(CURATED, { codex: {} });
  const catalog = [codexOnly, cloud];

  it('gives the install to the marketplace Claude Code registered under that name', () => {
    expect(
      readClaudeInstalledItemState(cloud, 'short-answers', catalog),
    ).toEqual({ ids: [`short-answers@${CURATED}`], enabled: true });
  });

  it('does not give it to a Codex-only marketplace whose id is the same name', () => {
    expect(
      readClaudeInstalledItemState(codexOnly, 'short-answers', catalog),
    ).toEqual({ ids: [], enabled: true });
  });

  it('still fails closed when two marketplaces register the same Claude name', () => {
    const other = marketplace('other', {
      claude: { marketplaceName: CURATED },
    });
    expect(() =>
      readClaudeInstalledItemState(cloud, 'short-answers', [cloud, other]),
    ).toThrow('Claude marketplace identity is ambiguous');
  });

  it('reports an unresolved owner on that row alone when listing (CAN-9086)', () => {
    const other = marketplace('other', {
      claude: { marketplaceName: CURATED },
    });
    expect(
      readClaudeInstalledItemState(cloud, 'short-answers', [cloud, other], {
        strict: false,
      }),
    ).toEqual({ ids: [], enabled: true, ambiguous: true });
    expect(
      readClaudeInstalledItemState(cloud, 'other-plugin', [cloud, other], {
        strict: false,
      }),
    ).toEqual({ ids: [], enabled: true });
  });

  it('falls back to the id when no marketplace registered the name', () => {
    expect(
      readClaudeInstalledItemState(codexOnly, 'short-answers', [codexOnly]),
    ).toEqual({ ids: [`short-answers@${CURATED}`], enabled: true });
  });
});
