import { isSensitivePipelineInputName } from '@canopy/protocol/remote-control/shell';

export const MCP_REMOTE_FORCED_SIGN_IN_REFUSED =
  'This server is already signed in on that computer. To sign in again, clear its sign-in first or do it on that computer.';

export const MCP_REMOTE_SIGN_IN_FAILED =
  "Sign-in didn't finish. Check this server's sign-in on that computer.";

export const MCP_REMOTE_SIGN_IN_CREDENTIALS =
  "This server's address includes credentials; sign in on that computer.";

const CREDENTIAL_PARTS = [
  'secret',
  'token',
  'password',
  'passwd',
  'apikey',
  'credential',
  'privatekey',
  'jwt',
  'bearer',
];
const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'code',
  'key',
  'pwd',
  'session',
  'sessionid',
  'sid',
  'sig',
  'signature',
  'auth',
  'authorization',
]);

const RELAYED_OAUTH_KEYS: ReadonlySet<string> = new Set(['session_state']);

function isCredentialKey(key: string): boolean {
  const name = key.toLowerCase().replace(/[-_]/g, '');
  return (
    (!RELAYED_OAUTH_KEYS.has(key.toLowerCase()) &&
      (isSensitivePipelineInputName(key) ||
        isSensitivePipelineInputName(key.toLowerCase()))) ||
    CREDENTIAL_KEYS.has(name) ||
    name.endsWith('key') ||
    CREDENTIAL_PARTS.some((part) => name.includes(part))
  );
}

const SECRET_PATH = /\/s\/[^/]+\//;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function pathCarriesCredentials(path: string): boolean {
  let parts: string[];
  try {
    parts = path
      .split('/')
      .flatMap((part) => decodeURIComponent(part).split('/'));
  } catch {
    return true;
  }
  return (
    SECRET_PATH.test(parts.join('/')) ||
    parts.some(
      (part) =>
        /%[\da-f]{2}/i.test(part) ||
        (/^[\w-]{32,}$/.test(part) && !UUID.test(part)),
    )
  );
}

export function signInPageCarriesCredentials(page: URL): boolean {
  const urls = [page];
  const resource = page.searchParams.get('resource');
  if (resource && URL.canParse(resource)) urls.push(new URL(resource));
  return urls.some(
    (url) =>
      url.username !== '' ||
      url.password !== '' ||
      url.hash !== '' ||
      pathCarriesCredentials(url.pathname) ||
      Array.from(url.searchParams.keys()).some(isCredentialKey),
  );
}
