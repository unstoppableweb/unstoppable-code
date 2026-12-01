import { cert, getApps, initializeApp, type App } from 'firebase-admin/app';
import { getMessaging, type MulticastMessage } from 'firebase-admin/messaging';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isRecord } from '@/lib/api-utils';

const logger = loggerFor('push-service');

export interface PushNotification {
  title: string;
  /** iOS shows a separate subtitle line; Android prepends it to the body. */
  subtitle?: string;
  body: string;
  data?: Record<string, string>;
  /** Groups related notifications into one iOS thread. */
  threadId?: string;
  /** A newer push with the same key replaces the displayed one. */
  collapseKey?: string;
}

function buildMulticastMessage(
  tokens: string[],
  notification: PushNotification,
): MulticastMessage {
  const { title, subtitle, body, threadId, collapseKey } = notification;
  return {
    tokens,
    notification: {
      title,
      body: subtitle === undefined ? body : `${subtitle}\n${body}`,
    },
    data: notification.data,
    apns: {
      ...(collapseKey === undefined
        ? {}
        : { headers: { 'apns-collapse-id': collapseKey } }),
      payload: {
        aps: {
          sound: 'default',
          ...(threadId === undefined ? {} : { threadId }),
          ...(subtitle === undefined
            ? {}
            : { alert: { title, subtitle, body } }),
        },
      },
    },
    android: {
      priority: 'high',
      ...(collapseKey === undefined
        ? {}
        : { notification: { tag: collapseKey } }),
    },
  };
}

export interface SendPushResult {
  sent: number;
  pruned: number;
  skipped: boolean;
  /** Every attempted token failed with an error that may succeed on retry. */
  retryable?: true;
}

interface FcmServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  /** Key fingerprint logged (never the key itself) so a mounted credential
   * can be compared byte-for-byte against the Secret Manager version when
   * diagnosing FCM auth failures. */
  privateKeyId: string | undefined;
}

const PRUNABLE_ERROR_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);
const FCM_MULTICAST_TOKEN_LIMIT = 500;
const MAX_LOGGED_PUSH_ERROR_LENGTH = 500;

function boundedPushErrorValue(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return undefined;
  }
  return String(value).slice(0, MAX_LOGGED_PUSH_ERROR_LENGTH);
}

function pushErrorMeta(error: unknown): {
  errorCode: string | undefined;
  errorMessage: string;
} {
  const errorCode = isRecord(error)
    ? boundedPushErrorValue(error.code)
    : undefined;
  const errorMessage = boundedPushErrorValue(
    error instanceof Error ? error.message : error,
  );
  return {
    errorCode,
    errorMessage: errorMessage ?? 'Unknown push provider error',
  };
}

// `undefined` = not yet resolved this module-load; `null` = unconfigured.
let cachedApp: App | null | undefined;

function readServiceAccount(): FcmServiceAccount | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    logger.warn('FCM disabled: FCM_SERVICE_ACCOUNT_JSON is not set');
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Length (not content) distinguishes a truncated mount from bad JSON.
    logger.error('FCM disabled: FCM_SERVICE_ACCOUNT_JSON is not valid JSON', {
      rawLength: raw.length,
    });
    return null;
  }
  if (!isRecord(parsed)) {
    logger.error('FCM disabled: FCM_SERVICE_ACCOUNT_JSON is not an object', {
      rawLength: raw.length,
    });
    return null;
  }
  const projectId = parsed.project_id;
  const clientEmail = parsed.client_email;
  const privateKey = parsed.private_key;
  const privateKeyId = parsed.private_key_id;
  if (
    typeof projectId !== 'string' ||
    typeof clientEmail !== 'string' ||
    typeof privateKey !== 'string'
  ) {
    logger.error('FCM disabled: service account JSON is missing fields', {
      hasProjectId: typeof projectId === 'string',
      hasClientEmail: typeof clientEmail === 'string',
      hasPrivateKey: typeof privateKey === 'string',
    });
    return null;
  }
  return {
    projectId,
    clientEmail,
    privateKey,
    privateKeyId: typeof privateKeyId === 'string' ? privateKeyId : undefined,
  };
}

function resolveApp(): App | null {
  if (cachedApp !== undefined) {
    return cachedApp;
  }
  const account = readServiceAccount();
  if (!account) {
    cachedApp = null;
    return null;
  }
  const existing = getApps();
  const app =
    existing.length > 0 && existing[0]
      ? existing[0]
      : initializeApp({
          credential: cert({
            projectId: account.projectId,
            clientEmail: account.clientEmail,
            privateKey: account.privateKey,
          }),
        });
  logger.info('FCM app initialized', {
    projectId: account.projectId,
    clientEmail: account.clientEmail,
    privateKeyId: account.privateKeyId,
    privateKeyLength: account.privateKey.length,
    reusedExistingApp: existing.length > 0,
  });
  cachedApp = app;
  return app;
}

export function isPushConfigured(): boolean {
  return resolveApp() !== null;
}

export async function sendPushToUser(
  userId: number,
  notification: PushNotification,
): Promise<SendPushResult> {
  const app = resolveApp();
  if (!app) {
    logger.warn('Push send skipped: FCM is not configured', { userId });
    return { sent: 0, pruned: 0, skipped: true };
  }

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { pushEnabled: true },
  });
  if (!user || !user.pushEnabled) {
    logger.info('Push send skipped: push disabled for user', {
      userId,
      userFound: user !== null,
    });
    return { sent: 0, pruned: 0, skipped: true };
  }

  const rows = await prisma.deviceToken.findMany({
    where: { userId },
    select: { token: true },
  });
  const tokenList = rows.map((row) => row.token);
  if (tokenList.length === 0) {
    logger.info('Push not sent: no device tokens registered', { userId });
    return { sent: 0, pruned: 0, skipped: false };
  }

  const messaging = getMessaging(app);
  const invalidTokens: string[] = [];
  const errorCodeCounts: Record<string, number> = Object.create(null);
  let firstErrorMessage: string | undefined;
  let firstRequestError: unknown;
  let sent = 0;
  let retryableFailures = 0;

  for (
    let start = 0;
    start < tokenList.length;
    start += FCM_MULTICAST_TOKEN_LIMIT
  ) {
    const tokens = tokenList.slice(start, start + FCM_MULTICAST_TOKEN_LIMIT);
    const message = buildMulticastMessage(tokens, notification);

    let response: Awaited<ReturnType<typeof messaging.sendEachForMulticast>>;
    try {
      response = await messaging.sendEachForMulticast(message);
    } catch (error) {
      logger.error('Push send request failed', {
        userId,
        tokenCount: tokenList.length,
        chunkTokenCount: tokens.length,
        sent,
        pruned: invalidTokens.length,
        ...pushErrorMeta(error),
      });
      firstRequestError ??= error;
      continue;
    }
    sent += response.successCount;
    response.responses.forEach((resp, index) => {
      if (resp.success) {
        return;
      }
      const code = resp.error?.code ?? 'unknown';
      errorCodeCounts[code] = (errorCodeCounts[code] ?? 0) + 1;
      if (firstErrorMessage === undefined && resp.error) {
        firstErrorMessage = resp.error.message;
      }
      const token = tokens[index];
      if (PRUNABLE_ERROR_CODES.has(code)) {
        if (token) {
          invalidTokens.push(token);
        }
      } else {
        retryableFailures += 1;
      }
    });
  }

  if (invalidTokens.length > 0) {
    // Best effort: messages may already have been accepted, so a pruning
    // failure must not read as a failed send (callers would retry and
    // deliver twice). The next send prunes the same tokens again.
    try {
      await prisma.deviceToken.deleteMany({
        where: { token: { in: invalidTokens } },
      });
    } catch (error) {
      logger.warn('Pruning invalid push tokens failed', {
        userId,
        count: invalidTokens.length,
        error,
      });
    }
  }

  if (sent === 0 && firstRequestError !== undefined) {
    throw firstRequestError;
  }

  const failureCount = tokenList.length - sent;
  const sendMeta = {
    userId,
    tokenCount: tokenList.length,
    sent,
    pruned: invalidTokens.length,
    errorCodeCounts,
    firstErrorMessage,
  };
  if (failureCount > 0) {
    // Operational note: FCM reports an invalid/rejected APNs auth key as
    // `messaging/third-party-auth-error` with a generic 401 "request is
    // missing required authentication credential" message. That error is
    // about FCM's credential for Apple (Firebase console → Apple app
    // configuration), not this service's FCM credential — verified the hard
    // way in the Aug 2026 push outage (see PRs #2218–#2270).
    logger.error('Push send had delivery failures', sendMeta);
  } else {
    logger.info('Push send succeeded', sendMeta);
  }

  const retryable = sent === 0 && retryableFailures > 0;
  return {
    sent,
    pruned: invalidTokens.length,
    skipped: retryable,
    ...(retryable ? { retryable: true as const } : {}),
  };
}
