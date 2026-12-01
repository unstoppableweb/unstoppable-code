// Cloud Vision SafeSearch image moderation (CAN-7960), moved verbatim from
// `uploads/gcs-storage.ts`: both auth paths, the likelihood sets and the
// fail-closed verdict. Loaded only through `image-moderator.ts`'s dynamic
// import, so a server with moderation `off` never evaluates the Vision SDK.

import { ImageAnnotatorClient } from '@google-cloud/vision';
// `googleAuthLibrary` is google-gax@5's re-export of its own bundled
// `google-auth-library@10`. The Vision client (which runs on gax@5) needs a v10
// auth object; see {@link getVisionRuntimeAuth} and the deployed-path comment in
// {@link getVisionClient} for why the app's v9 `google-auth-library` cannot be
// shared with it.
import { googleAuthLibrary } from 'google-gax';
import {
  GCP_SCOPES,
  parseLocalServiceAccountKey,
  requireRuntimeServiceAccount,
} from '@/lib/gcp/runtime-storage';
import type {
  ImageModerationInput,
  ImageModerationVerdict,
  ImageModerator,
} from './image-moderator';

/** SafeSearch likelihoods that reject an image. */
const UNSAFE_LIKELIHOODS = new Set(['LIKELY', 'VERY_LIKELY']);

/** SafeSearch likelihoods that indicate a definitive moderation verdict. */
const KNOWN_LIKELIHOODS = new Set([
  'VERY_UNLIKELY',
  'UNLIKELY',
  'POSSIBLE',
  'LIKELY',
  'VERY_LIKELY',
]);

let visionRuntimeAuth: InstanceType<
  typeof googleAuthLibrary.GoogleAuth
> | null = null;

/**
 * v10 impersonated auth for the Cloud Vision client, built from google-gax@5's
 * bundled `google-auth-library@10` (re-exported as `googleAuthLibrary`). The
 * Vision client runs on gax@5, whose transports require the v10 auth contract:
 * the gRPC path calls `getRequestHeaders().forEach(...)` (v10 returns a
 * `Headers` instance; v9 returns a plain object → `t.forEach is not a function`)
 * and the REST/`fallback` path calls `auth.fetch(...)` (a method v10 adds and v9
 * lacks → `auth.fetch is not a function`). Passing the v9 {@link getRuntimeAuth}
 * object breaks both. This builds the same runtime-GSA impersonation from v10 so
 * the Vision auth is natively gax-compatible — no cross-major cast needed.
 */
async function getVisionRuntimeAuth(): Promise<
  InstanceType<typeof googleAuthLibrary.GoogleAuth>
> {
  // Like {@link getRuntimeAuth}, the cached client is intentionally long-lived:
  // `GoogleAuth`/`Impersonated` refresh the (1h-lifetime) impersonated token
  // internally, so this instance stays valid for the process lifetime and needs
  // no invalidation.
  if (visionRuntimeAuth) {
    return visionRuntimeAuth;
  }

  const targetPrincipal = requireRuntimeServiceAccount();
  const sourceClient = await new googleAuthLibrary.GoogleAuth({
    scopes: GCP_SCOPES,
  }).getClient();
  const impersonated = new googleAuthLibrary.Impersonated({
    sourceClient,
    targetPrincipal,
    targetScopes: GCP_SCOPES,
    lifetime: 3600,
  });

  visionRuntimeAuth = new googleAuthLibrary.GoogleAuth({
    authClient: impersonated,
  });
  return visionRuntimeAuth;
}

let visionClient: ImageAnnotatorClient | null = null;

async function getVisionClient(): Promise<ImageAnnotatorClient> {
  if (visionClient) {
    return visionClient;
  }

  const localKey = process.env.LOCAL_GS_UPLOAD_KEY;
  const parsedKey = localKey ? parseLocalServiceAccountKey(localKey) : null;

  if (parsedKey) {
    // No `auth` is passed, so gax builds its own internal v10 `GoogleAuth` from
    // these credentials — a v10 auth that satisfies gax's transports (see the
    // deployed-path comment below). `fallback: true` keeps local dev on the same
    // HTTP REST transport as staging/prod.
    visionClient = new ImageAnnotatorClient({
      fallback: true,
      projectId: parsedKey.project_id,
      credentials: {
        private_key: parsedKey.private_key,
        client_email: parsedKey.client_email,
      },
    });
    return visionClient;
  }

  // The Vision client runs on google-gax@5, whose transports require a v10
  // `google-auth-library` auth object. The app's {@link getRuntimeAuth} is v9
  // (pinned by `@google-cloud/storage@7`), and gax@5 breaks on it both ways:
  // the gRPC path calls `getRequestHeaders().forEach(...)` (v9 returns a plain
  // object, not a `Headers`, → `t.forEach is not a function`) and the REST
  // (`fallback`) path calls `auth.fetch(...)` (a method only v10 has →
  // `auth.fetch is not a function`). Both surface as "Unable to save avatar." at
  // the commit step. {@link getVisionRuntimeAuth} builds the same runtime-GSA
  // impersonation from gax's bundled v10 library, so the auth is natively
  // gax-compatible (no cross-major cast). `fallback: true` runs it over HTTP
  // REST, which is the more robust transport in the Next.js server runtime for a
  // single SafeSearch call.
  const auth = await getVisionRuntimeAuth();
  visionClient = new ImageAnnotatorClient({ fallback: true, auth });
  return visionClient;
}

/**
 * Run SafeSearch on the image: by its `gs://` URI when the store provides one
 * (hosted GCS, so the call is unchanged), otherwise on its bytes.
 *
 * Fails closed: if SafeSearch returns no usable verdict (missing annotation or
 * all-`UNKNOWN` likelihoods) the image is treated as unsafe and not published,
 * so an unmoderated object can never reach the public store. A Vision error
 * propagates, so the commit fails and nothing is published.
 */
async function moderate(
  input: ImageModerationInput,
): Promise<ImageModerationVerdict> {
  const client = await getVisionClient();
  const [result] = await client.safeSearchDetection(
    input.nativeUri ?? { image: { content: await input.read() } },
  );
  const annotation = result.safeSearchAnnotation;

  // `spoof` (parody/meme edit) is not unsafe content, so it is used only to
  // confirm a scan ran — not as a rejection signal. The content categories
  // below are the ones that actually reject an image.
  const contentLikelihoods = annotation
    ? [
        annotation.adult,
        annotation.violence,
        annotation.medical,
        annotation.racy,
      ]
    : [];
  const verdictLikelihoods = annotation
    ? [...contentLikelihoods, annotation.spoof]
    : [];

  // Fail closed when no definitive verdict is available: a missing annotation
  // or only `UNKNOWN`/non-string likelihoods means moderation never actually
  // ran, so the image must not be published.
  const hasUsableVerdict = verdictLikelihoods.some(
    (likelihood) =>
      typeof likelihood === 'string' && KNOWN_LIKELIHOODS.has(likelihood),
  );
  const isUnsafe =
    !hasUsableVerdict ||
    contentLikelihoods.some(
      (likelihood) =>
        typeof likelihood === 'string' && UNSAFE_LIKELIHOODS.has(likelihood),
    );

  return isUnsafe ? 'unsafe' : 'safe';
}

export const visionImageModerator: ImageModerator = {
  mode: 'vision',
  moderate,
};
