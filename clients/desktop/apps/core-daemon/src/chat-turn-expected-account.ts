import {
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE,
  CORE_CHAT_RESUME_PAYER_CHANGED_MESSAGE,
  coreChatAccountKey,
  type CoreProviderAuthStatus,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';

type Provider = 'claude' | 'codex';

export type ExpectedAccountRefusal =
  | 'account_unknown'
  | 'account_changed'
  | 'payer_changed';

export type SignedInAccountReader = (
  provider: Provider,
) => Promise<string | undefined>;

export const EXPECTED_ACCOUNT_MESSAGES: Readonly<
  Record<ExpectedAccountRefusal, string>
> = {
  account_unknown: CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  account_changed: CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE,
  payer_changed: CORE_CHAT_RESUME_PAYER_CHANGED_MESSAGE,
};

const ACCOUNT_READ_MS = 10_000;

export const isExpectedAccountRefusal = (
  reason: string,
): reason is ExpectedAccountRefusal =>
  reason === 'account_unknown' ||
  reason === 'account_changed' ||
  reason === 'payer_changed';

export function signedInAccountOf(
  provider: Provider,
  status:
    | Pick<
        CoreProviderAuthStatus,
        'authenticated' | 'accountEmail' | 'accountKind' | 'probeFailed'
      >
    | null
    | undefined,
): string | undefined {
  return status?.authenticated === true &&
    status.probeFailed !== true &&
    status.accountKind === 'subscription'
    ? coreChatAccountKey(provider, status.accountEmail)
    : undefined;
}

export function createSignedInAccountReader(options: {
  readonly probe: (provider: Provider) => Promise<CoreProviderAuthStatus>;
  readonly customProfile: (provider: Provider) => boolean;
  readonly waitMs?: number;
}): SignedInAccountReader {
  return async (provider) => {
    if (options.customProfile(provider)) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(
        () => resolve(undefined),
        options.waitMs ?? ACCOUNT_READ_MS,
      );
      timer.unref?.();
    });
    try {
      return signedInAccountOf(
        provider,
        await Promise.race([options.probe(provider), late]),
      );
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
}

export function expectedPayerRefusal(
  { expectedAccount }: { readonly expectedAccount?: string },
  route: WorkerAgentTurnCredentialRoute,
): 'payer_changed' | undefined {
  return expectedAccount === undefined || route === 'native'
    ? undefined
    : 'payer_changed';
}

export async function expectedAccountRefusal(
  { expectedAccount }: { readonly expectedAccount?: string },
  provider: Provider,
  read: SignedInAccountReader | undefined,
): Promise<ExpectedAccountRefusal | undefined> {
  if (expectedAccount === undefined) return undefined;
  const now = await read?.(provider).catch(() => undefined);
  if (now === undefined) return 'account_unknown';
  return now === expectedAccount ? undefined : 'account_changed';
}
