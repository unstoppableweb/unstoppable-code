import { app } from 'electron';
import {
  CLIENT_SURFACE_HEADER,
  CLIENT_SURFACE_VERSION_HEADER,
  parseClientVersionHeader,
  type ClientSurface,
} from '@canopy/protocol/client-surface';
import {
  MAX_PRODUCT_ACTIVITY_ORGANIZATION_ID_LENGTH,
  PRODUCT_ACTIVITY_TURNS_PATH,
  type ProductActivityTurnRequest,
} from '@canopy/protocol/product-activity';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
} from './client';

const DESKTOP_CLIENT_SURFACE: ClientSurface = 'desktop';
const REQUEST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 30_000;
const RETRY_JITTER_MS = 5_000;

const retryTimers = new Set<NodeJS.Timeout>();
let retryGeneration = 0;

export interface DesktopChatTurnActivityInput {
  turnKey: string;
  organizationExternalId: string | undefined;
}

function surfaceHeaders(): Record<string, string> {
  const version = parseClientVersionHeader(app.getVersion());
  return {
    [CLIENT_SURFACE_HEADER]: DESKTOP_CLIENT_SURFACE,
    ...(version === null ? {} : { [CLIENT_SURFACE_VERSION_HEADER]: version }),
  };
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof CanopyCloudClientError)) return false;
  if (error.code === 'network-error') return true;
  return (
    error.code === 'http-error' &&
    error.status !== undefined &&
    error.status >= 500
  );
}

async function send(
  body: string,
  credentialContext: CanopyCloudCredentialContext,
  retryOnFailure: boolean,
  generation: number,
): Promise<void> {
  try {
    await requestCanopyCloudJson(PRODUCT_ACTIVITY_TURNS_PATH, {
      method: 'POST',
      body,
      headers: surfaceHeaders(),
      timeoutMs: REQUEST_TIMEOUT_MS,
      credentialContext,
    });
  } catch (error) {
    if (!retryOnFailure || !isRetryable(error)) return;
    if (generation !== retryGeneration) return;
    scheduleRetry(body, credentialContext, generation);
  }
}

function scheduleRetry(
  body: string,
  credentialContext: CanopyCloudCredentialContext,
  generation: number,
): void {
  const delayMs = RETRY_DELAY_MS + Math.floor(Math.random() * RETRY_JITTER_MS);
  const timer = setTimeout(() => {
    retryTimers.delete(timer);
    void send(body, credentialContext, false, generation);
  }, delayMs);
  timer.unref();
  retryTimers.add(timer);
}

function sendableOrganizationId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value.trim().length === 0) return undefined;
  if (value.length > MAX_PRODUCT_ACTIVITY_ORGANIZATION_ID_LENGTH) {
    return undefined;
  }
  return value;
}

export async function reportDesktopChatTurnActivity(
  input: DesktopChatTurnActivityInput,
): Promise<void> {
  const generation = retryGeneration;
  try {
    const organizationExternalId = sendableOrganizationId(
      input.organizationExternalId,
    );
    const request: ProductActivityTurnRequest =
      organizationExternalId === undefined
        ? { turnKey: input.turnKey }
        : { turnKey: input.turnKey, organizationExternalId };
    const credentialContext = await resolveCanopyCloudCredentialContext();
    if (generation !== retryGeneration) return;
    await send(JSON.stringify(request), credentialContext, true, generation);
  } catch {}
}

export function clearProductActivityRetryTimers(): void {
  retryGeneration += 1;
  retryTimers.forEach((timer) => clearTimeout(timer));
  retryTimers.clear();
}
