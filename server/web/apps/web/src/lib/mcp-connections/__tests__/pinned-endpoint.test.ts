/**
 * The endpoint a start may pin for a curated server (CAN-6176). A desktop
 * pins the exact URL its consent dialog showed, so a catalog that gained
 * options since the desktop read it refuses the pinned base URL, and the
 * secret is never stored for an endpoint the person didn't see.
 */
import {
  acceptsPinnedEndpoint,
  acceptsPinnedTokenEndpoint,
  clientForRegistration,
} from '../pinned-endpoint';

const BASE = 'https://global.example.test/mcp';
const EU = 'https://eu.example.test/mcp';
const US = 'https://us.example.test/mcp';

describe('a pinned curated endpoint (CAN-6176)', () => {
  it('accepts the base URL only while the server has no endpoint options', () => {
    expect(acceptsPinnedEndpoint({ url: BASE }, BASE)).toBe(true);
    expect(acceptsPinnedEndpoint({ url: BASE, urlOptions: [] }, BASE)).toBe(
      true,
    );
    // The catalog has since gained options: the base the dialog showed is
    // refused, never remapped to one of them.
    expect(
      acceptsPinnedEndpoint(
        { url: BASE, urlOptions: [{ url: EU, label: 'EU' }] },
        BASE,
      ),
    ).toBe(false);
  });

  it('accepts exactly a listed option, and refuses anything else', () => {
    const entry = {
      url: BASE,
      urlOptions: [
        { url: EU, label: 'EU' },
        { url: US, label: 'US' },
      ],
    };
    expect(acceptsPinnedEndpoint(entry, EU)).toBe(true);
    expect(acceptsPinnedEndpoint(entry, US)).toBe(true);
    for (const unlisted of [
      'https://elsewhere.example.test/mcp',
      `${EU}/`,
      'https://EU.example.test/mcp',
    ])
      expect(acceptsPinnedEndpoint(entry, unlisted)).toBe(false);
    // With no options, only the exact base URL.
    expect(acceptsPinnedEndpoint({ url: BASE }, `${BASE}/`)).toBe(false);
    expect(acceptsPinnedEndpoint({ url: BASE }, EU)).toBe(false);
  });

  it('accepts a client secret’s token endpoint only when it is exactly the one the catalog pins', () => {
    const TOKEN = 'https://login.example.test/oauth/token';
    const entry = {
      oauthHints: {
        authorizationUrl: 'https://login.example.test/authorize',
        tokenUrl: TOKEN,
      },
    };
    expect(acceptsPinnedTokenEndpoint(entry, TOKEN)).toBe(true);
    // The catalog now pins another, or none, or doesn't list the server.
    expect(
      acceptsPinnedTokenEndpoint(
        entry,
        'https://old-login.example.test/oauth/token',
      ),
    ).toBe(false);
    expect(acceptsPinnedTokenEndpoint({}, TOKEN)).toBe(false);
    expect(acceptsPinnedTokenEndpoint(undefined, TOKEN)).toBe(false);
  });

  it('passes on only the client id and secret, so the named token endpoint is never stored or logged', () => {
    const passed = clientForRegistration({
      clientId: 'client-1',
      clientSecret: 'secret-value-4417',
      tokenEndpoint: 'https://login.example.test/oauth/token',
    });
    expect(passed).toEqual({
      clientId: 'client-1',
      clientSecret: 'secret-value-4417',
    });
    expect(JSON.stringify(passed)).not.toContain('login.example.test');
    expect(clientForRegistration({ clientId: 'client-1' })).toEqual({
      clientId: 'client-1',
    });
    expect(clientForRegistration(undefined)).toBeUndefined();
  });

  it('refuses any pinned endpoint for a server the catalog does not list', () => {
    expect(acceptsPinnedEndpoint(undefined, BASE)).toBe(false);
  });
});
