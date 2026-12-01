// ---------------------------------------------------------------------------
// The runner layer the web core pins for cloud run sandboxes (CAN-6619,
// plan CP-19).
//
// Core starts each run sandbox with `runnerLayer: { digest, url }`
// (REG-3145): the gzipped runner bundle at a public HTTPS URL with no
// credentials, query or fragment, checked against the digest before it is
// unpacked. canopy's `publish-pipeline-runner.yml` publishes each target's
// content-addressed artifact to the release-assets bucket, and each
// environment pins one (docs/planning/2026-11-12-can-6619-cloud-run-
// supervisor/README.md, Who publishes the runner layer):
//
// - `PIPELINE_RUNNER_LAYER_URL`: the linux-x64 artifact's URL,
//   `https://releases.unstoppable.ai/pipeline-runner/linux-x64/sha256-<hex>.tar.gz`;
// - `PIPELINE_RUNNER_LAYER_DIGEST`: its manifest's `artifact.digest`,
//   `sha256:<hex>`.
//
// Unset or invalid, no layer is pinned and the supervisor provisions no
// sandbox: runs wait, retried on the backoff.
// ---------------------------------------------------------------------------

export interface CloudRunRunnerLayer {
  readonly digest: string;
  readonly url: string;
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Why a runner layer URL is one Core refuses, or null. */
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

/** The pinned runner layer, or null when none is configured or valid. */
export function readCloudRunRunnerLayer(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CloudRunRunnerLayer | null {
  const url = env.PIPELINE_RUNNER_LAYER_URL?.trim() ?? '';
  const digest = env.PIPELINE_RUNNER_LAYER_DIGEST?.trim() ?? '';
  if (url === '' || !DIGEST.test(digest)) return null;
  if (runnerLayerUrlProblem(url) !== null) return null;
  // The artifact is named by its own digest; a mismatch is a misconfiguration.
  const named = /\/sha256-([0-9a-f]{64})\.tar\.gz$/.exec(new URL(url).pathname);
  if (named !== null && `sha256:${named[1] ?? ''}` !== digest) return null;
  return { digest, url };
}
