import { ImageAnnotatorClient } from '@google-cloud/vision';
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

const UNSAFE_LIKELIHOODS = new Set(['LIKELY', 'VERY_LIKELY']);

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

async function getVisionRuntimeAuth(): Promise<
  InstanceType<typeof googleAuthLibrary.GoogleAuth>
> {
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

  const auth = await getVisionRuntimeAuth();
  visionClient = new ImageAnnotatorClient({ fallback: true, auth });
  return visionClient;
}

async function moderate(
  input: ImageModerationInput,
): Promise<ImageModerationVerdict> {
  const client = await getVisionClient();
  const [result] = await client.safeSearchDetection(
    input.nativeUri ?? { image: { content: await input.read() } },
  );
  const annotation = result.safeSearchAnnotation;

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
