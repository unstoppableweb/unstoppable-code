export interface CloudRunRunnerLayer {
  readonly digest: string;
  readonly url: string;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function runnerLayerUrlProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'not https';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  if (url.search !== '' || raw.includes('?')) return 'carries a query';
  if (url.hash !== '' || raw.includes('#')) return 'carries a fragment';
  return null;
}

export function readCloudRunRunnerLayer(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CloudRunRunnerLayer | null {
  const url = env.PIPELINE_RUNNER_LAYER_URL?.trim() ?? '';
  const digest = env.PIPELINE_RUNNER_LAYER_DIGEST?.trim() ?? '';
  if (url === '' || !DIGEST.test(digest)) return null;
  if (runnerLayerUrlProblem(url) !== null) return null;
  const named = /\/sha256-([0-9a-f]{64})\.tar\.gz$/.exec(new URL(url).pathname);
  if (named !== null && `sha256:${named[1] ?? ''}` !== digest) return null;
  return { digest, url };
}
