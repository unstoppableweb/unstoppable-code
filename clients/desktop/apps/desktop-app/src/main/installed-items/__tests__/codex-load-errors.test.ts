import {
  hasTrackedCodexLoadError,
  trackedCodexMarketplaces,
} from '../codex-load-errors';

const tracked = '/marketplaces/team/.claude-plugin/marketplace.json';
const untracked = '/elsewhere/broken/.claude-plugin/marketplace.json';
const codexFacet = { facets: { codex: {} } };

describe('hasTrackedCodexLoadError', () => {
  it('ignores a load failure in a marketplace the catalog does not track', () => {
    expect(
      hasTrackedCodexLoadError(
        [{ marketplacePath: untracked }],
        [{ marketplacePath: tracked }],
      ),
    ).toBe(false);
  });

  it('fails closed for a load failure inside a tracked marketplace', () => {
    expect(
      hasTrackedCodexLoadError(
        [{ marketplacePath: tracked }],
        [{ marketplacePath: tracked }],
      ),
    ).toBe(true);
  });

  it('fails closed when a tracked marketplace has no known root', () => {
    expect(
      hasTrackedCodexLoadError([{ marketplacePath: untracked }], [{}]),
    ).toBe(true);
  });

  it('reports nothing without load failures or tracked marketplaces', () => {
    expect(hasTrackedCodexLoadError([], [{}])).toBe(false);
    expect(hasTrackedCodexLoadError([{ marketplacePath: tracked }], [])).toBe(
      false,
    );
  });
});

describe('trackedCodexMarketplaces', () => {
  it('keeps Codex catalog marketplaces Codex listed or accepted', () => {
    expect(
      trackedCodexMarketplaces(
        [
          {
            name: 'team',
            plugins: [codexFacet],
            providerStatus: { codex: { marketplacePath: tracked } },
          },
          {
            name: 'accepted',
            plugins: [codexFacet],
            providerStatus: { codex: { accepted: true } },
          },
          { name: 'unregistered', plugins: [codexFacet] },
          { name: 'claude-only', plugins: [{}] },
        ],
        [{ name: 'team', path: tracked }],
      ),
    ).toEqual([
      { marketplacePath: tracked, listedPath: tracked },
      { marketplacePath: null, listedPath: null },
    ]);
  });
});
