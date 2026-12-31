import type { LDContext } from '@launchdarkly/node-server-sdk';
import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const WINDOWS_DOWNLOAD_FLAG = SERVER_ONLY_FEATURE_FLAGS.windowsDownloadEnabled;

const ANONYMOUS_CONTEXT: LDContext = {
  kind: 'user',
  key: 'anonymous-web-windows-download',
  anonymous: true,
};

export async function isWindowsDownloadEnabledForAnonymous(): Promise<boolean> {
  return serverOnlyVariation(WINDOWS_DOWNLOAD_FLAG.key, ANONYMOUS_CONTEXT);
}
