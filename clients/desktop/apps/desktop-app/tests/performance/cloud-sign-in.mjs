import { setTimeout as delay } from 'node:timers/promises';

/** The key the mock cloud's desktop sign-in exchange answers with. */
export const MOCK_DESKTOP_AUTH_API_KEY = 'csk_desktop_auth_e2e';

/**
 * Signs a real (non-guest) account in, for surfaces a guest does not get. An
 * E2E build comes up signed out and takes `manualKey`. A production bundle
 * comes up as the mock cloud's guest, and a manual key cannot replace a guest
 * session, so it signs in through its own desktop sign-in flow: the runner
 * stands in for the browser, taking the authorize URL main would open and
 * answering main's loopback callback with a code, which the mock exchanges
 * for a real account's key. Returns the key the account holds, which keys
 * the mock's per-account state.
 */
export async function signInRealCloudAccount(
  page,
  electronApp,
  { scenario, manualKey },
) {
  const manual = await page.evaluate(async (apiKey) => {
    const result = await window.api.saveCanopyCloudApiKey({ apiKey });
    return {
      authenticated: result.status?.authenticated === true,
      guest:
        result.account?.credentialSource === 'guest' ||
        result.account?.authMode === 'guest',
      error: result.status?.error ?? null,
    };
  }, manualKey);
  if (manual.authenticated) {
    await page.evaluate(() =>
      window.dispatchEvent(new Event('canopy:cloud-account-changed')),
    );
    return manualKey;
  }
  if (!manual.guest) {
    throw new Error(`${scenario} could not sign in: ${String(manual.error)}`);
  }
  await electronApp.evaluate(({ shell }) => {
    const original = shell.openExternal;
    globalThis.__perfCloudSignIn = { url: null, original };
    shell.openExternal = async (url) => {
      globalThis.__perfCloudSignIn.url = url;
    };
  });
  try {
    const login = page.evaluate(async () => {
      const result = await window.api.startCanopyCloudOAuthLogin();
      return {
        authenticated: result.status?.authenticated === true,
        guest:
          result.account?.credentialSource === 'guest' ||
          result.account?.authMode === 'guest',
        error: result.status?.error ?? null,
      };
    });
    // Awaited below; a failure before then must not go unhandled.
    login.catch(() => undefined);
    let authorizeUrl = null;
    const deadline = Date.now() + 30_000;
    while (authorizeUrl === null) {
      authorizeUrl = await electronApp.evaluate(
        () => globalThis.__perfCloudSignIn?.url ?? null,
      );
      if (authorizeUrl !== null) break;
      if (Date.now() > deadline) {
        throw new Error(
          `${scenario}: the desktop sign-in never opened its authorize URL`,
        );
      }
      await delay(100);
    }
    const authorize = new URL(authorizeUrl);
    const redirect = authorize.searchParams.get('redirect_uri');
    const state = authorize.searchParams.get('state');
    if (redirect === null || state === null) {
      throw new Error(
        `${scenario}: the authorize URL has no redirect or state`,
      );
    }
    const callback = new URL(redirect);
    callback.searchParams.set('code', `${scenario}-perf`);
    callback.searchParams.set('state', state);
    const answered = await fetch(callback);
    await answered.arrayBuffer();
    const signedIn = await login;
    if (!signedIn.authenticated || signedIn.guest) {
      throw new Error(
        `${scenario} could not sign in through the desktop sign-in: ${String(signedIn.error)}`,
      );
    }
  } finally {
    await electronApp.evaluate(({ shell }) => {
      const signIn = globalThis.__perfCloudSignIn;
      if (signIn !== undefined) shell.openExternal = signIn.original;
      delete globalThis.__perfCloudSignIn;
    });
  }
  await page.evaluate(() =>
    window.dispatchEvent(new Event('canopy:cloud-account-changed')),
  );
  return MOCK_DESKTOP_AUTH_API_KEY;
}
