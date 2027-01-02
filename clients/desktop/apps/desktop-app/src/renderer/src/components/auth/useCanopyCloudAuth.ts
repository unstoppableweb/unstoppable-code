import { accountSignInStepSignsIn } from '@canopy/protocol/canopy-server/desktop-sign-in';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  CanopyCloudAccountPublicState,
  CanopyCloudSignInRequest,
  CanopyServerStatus,
} from '@canopy/desktop-shared/types';
import type { AccountSignInStepOutcome } from '@canopy/ui-app/account-sign-in';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import { brandText } from '@/lib/brand';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { describeSignInFailure } from '@/lib/sign-in-failure';

import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  getSecureStorageNotice,
  unavailableSecureStorageFailure,
  unknownSecureStorageFailure,
} from '@/lib/secureStorageNotice';

const TOKEN_SAVE_DEBOUNCE_MS = 600;

interface CanopyCloudErrorMessage {
  message: string;
}

function describeCanopyCloudStatus(
  status: CanopyServerStatus,
  account: CanopyCloudAccountPublicState,
): CanopyCloudErrorMessage | null {
  const storageFailure = account.secureStorageFailure;
  if (storageFailure)
    return { message: getSecureStorageNotice(storageFailure).description };
  if (status.error) {
    return { message: status.error };
  }
  if (status.missingCapabilities.length > 0) {
    return {
      message: `This server is missing something the app needs: ${status.missingCapabilities.join(', ')}`,
    };
  }
  if (
    status.authenticated &&
    status.account &&
    status.missingCapabilities.length === 0
  ) {
    return account.hasApiKey && account.storageAvailable
      ? null
      : {
          message:
            'Your credentials were not saved. Try again when secure storage is available.',
        };
  }
  return {
    message:
      "Couldn't log in with this key. Check the key and your connection.",
  };
}

export type CanopyCloudUiMode = 'oauth' | 'api_key';

function resolveInitialCloudMode(
  account: CanopyCloudAccountPublicState,
): CanopyCloudUiMode {
  if (
    account.authMode === 'oauth' ||
    account.credentialSource === 'oauth_desktop' ||
    isGuestAccount(account)
  ) {
    return 'oauth';
  }
  if (
    account.authMode === 'api_key' ||
    account.credentialSource === 'manual' ||
    account.hasApiKey
  ) {
    return 'api_key';
  }
  return 'oauth';
}

function isManualOrLegacyCloudCredential(
  account: CanopyCloudAccountPublicState | null,
): boolean {
  if (isGuestAccount(account)) {
    return false;
  }
  return (
    account?.authMode === 'api_key' ||
    account?.credentialSource === 'manual' ||
    (account !== null &&
      account.hasApiKey &&
      !account.authMode &&
      !account.credentialSource)
  );
}

export interface CanopyCloudConnectSuccess {
  mode: CanopyCloudUiMode;
  account: CanopyCloudAccountPublicState;
  replacedManualKey: boolean;
  upgradedFromGuest: boolean;
  guestDataMerged?: boolean;
}

let deferredConnectSuccess: CanopyCloudConnectSuccess | null = null;

let cloudCredentialWriteGeneration = 0;

function claimCloudCredentialWrite(): number {
  cloudCredentialWriteGeneration += 1;
  return cloudCredentialWriteGeneration;
}

export interface UseCanopyCloudAuthOptions {
  onConnectedChange?: (connected: boolean) => void;
  onConnectSuccess?: (result: CanopyCloudConnectSuccess) => void;
  autoSaveApiKey?: boolean;
}

export interface UseCanopyCloudAuthResult {
  cloudName: string;
  account: CanopyCloudAccountPublicState | null;
  accountInfo: CanopyCloudAccountPublicState['account'];
  loading: boolean;
  mode: CanopyCloudUiMode | null;
  setMode: (next: CanopyCloudUiMode) => void;
  apiKeyInput: string;
  handleApiKeyInputChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  apiKeyVisible: boolean;
  setApiKeyVisible: (next: boolean | ((prev: boolean) => boolean)) => void;
  validating: boolean;
  oauthPending: boolean;
  disconnecting: boolean;
  accountUnreadable: boolean;
  repairing: boolean;
  errorMessage: string | null;
  successMessage: string | null;
  storageAvailable: boolean;
  secureStorageFailure: SecureStorageFailure | null;
  retrySecureStorage: () => Promise<void>;
  storageRetrying: boolean;
  apiKeyConnected: boolean;
  oauthConnected: boolean;
  busy: boolean;
  statusGreen: boolean;
  connected: boolean;
  connectCompletionPending: boolean;
  handleStartOAuthLogin: () => Promise<void>;
  runSignInStep: (
    request: CanopyCloudSignInRequest,
  ) => Promise<AccountSignInStepOutcome>;
  handleCancelOAuthLogin: () => Promise<boolean>;
  handleDisconnect: () => Promise<void>;
  handleSubmitApiKey: () => Promise<void>;
  resetUnreadableAccount: () => Promise<boolean>;
}

export function useCanopyCloudAuth({
  onConnectedChange,
  onConnectSuccess,
  autoSaveApiKey = true,
}: UseCanopyCloudAuthOptions = {}): UseCanopyCloudAuthResult {
  const cloudName = useMemo(() => `${brandText.appName} Cloud`, []);
  const [account, setAccount] = useState<CanopyCloudAccountPublicState | null>(
    null,
  );
  const [cloudMode, setCloudMode] = useState<CanopyCloudUiMode | null>(null);
  const [loading, setLoading] = useState(true);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [apiKeyVisible, setApiKeyVisible] = useState(false);
  const [validating, setValidating] = useState(false);
  const [oauthPending, setOauthPending] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const [secureStorageFailure, setSecureStorageFailure] =
    useState<SecureStorageFailure | null>(null);
  const [storageRetrying, setStorageRetrying] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const apiKeySaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const apiKeySaveSequence = useRef(0);
  const apiKeyWriteInFlightRef = useRef<number | null>(null);
  const lastApiKeyWriteRef = useRef<{
    candidate: string;
    sequence: number;
    outcome: { state: 'queued' | 'submitted' | 'skipped' };
    settled: Promise<void>;
  } | null>(null);
  const lastSubmittedApiKeyRef = useRef<string | null>(null);
  const latestApiKeyInputRef = useRef(apiKeyInput);
  const hasApiKeyRef = useRef(false);
  const pendingApiKeyFlushRef = useRef(false);
  const storageAvailableRef = useRef(true);
  const mountedRef = useRef(true);
  const accountRef = useRef<CanopyCloudAccountPublicState | null>(null);
  const persistedApiKeyRef = useRef<string | null>(null);
  const accountSnapshotLoadedRef = useRef(false);
  const preserveEditorDuringDispatchRef = useRef(false);
  const accountReadSequenceRef = useRef(0);
  const oauthAttemptSequenceRef = useRef(0);
  const activeOauthAttemptRef = useRef<number | null>(null);
  const oauthCancelRequestedAttemptRef = useRef<number | null>(null);
  const oauthCancelInFlightAttemptRef = useRef<number | null>(null);
  const autoSaveApiKeyRef = useRef(autoSaveApiKey);
  const repairingRef = useRef(false);
  const storageRetryActionRef = useRef<'api_key' | 'oauth' | null>(null);

  const onConnectSuccessRef = useRef(onConnectSuccess);
  const connectAnnouncedRef = useRef(false);

  const [pendingConnectSuccess, setPendingConnectSuccess] =
    useState<CanopyCloudConnectSuccess | null>(null);

  useEffect(() => {
    onConnectSuccessRef.current = onConnectSuccess;
  }, [onConnectSuccess]);

  useEffect(() => {
    autoSaveApiKeyRef.current = autoSaveApiKey;
  }, [autoSaveApiKey]);

  const announceConnectSuccess = useCallback(
    (
      mode: CanopyCloudUiMode,
      next: CanopyCloudAccountPublicState,
      replacedManualKey: boolean,
      upgradedFromGuest: boolean,
      guestDataMerged?: boolean,
    ): void => {
      if (connectAnnouncedRef.current || isGuestAccount(next)) return;
      const success: CanopyCloudConnectSuccess = {
        mode,
        account: next,
        replacedManualKey,
        upgradedFromGuest,
        ...(guestDataMerged === undefined ? {} : { guestDataMerged }),
      };
      connectAnnouncedRef.current = true;
      trackProductEvent('Cloud account connected', {
        auth_mode: mode,
        replaced_manual_key: replacedManualKey,
        upgraded_from_guest: upgradedFromGuest,
        ...(guestDataMerged === undefined
          ? {}
          : { guest_data_merged: guestDataMerged }),
      });
      if (!mountedRef.current) {
        deferredConnectSuccess = success;
        return;
      }
      setPendingConnectSuccess(success);
    },
    [],
  );

  const dispatchAccountChanged = useCallback((preserveEditor = false): void => {
    preserveEditorDuringDispatchRef.current = preserveEditor;
    try {
      window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
    } finally {
      preserveEditorDuringDispatchRef.current = false;
    }
  }, []);

  const applyLoadedAccount = useCallback(
    (
      next: CanopyCloudAccountPublicState,
      apiKey: string,
      preserveEditor = false,
    ): void => {
      const diagnostic = next.secureStorageStatus;
      const availabilityFailure =
        diagnostic && !diagnostic.writeAvailable
          ? {
              ...unavailableSecureStorageFailure(),
              state: diagnostic.state,
              backend: diagnostic.backend,
              retryable:
                diagnostic.state === 'locked' ||
                diagnostic.state === 'unavailable',
            }
          : null;
      setSecureStorageFailure(
        next.secureStorageFailure ??
          availabilityFailure ??
          (next.storageAvailable ? null : unavailableSecureStorageFailure()),
      );
      const previous = accountRef.current;
      const sameCredential =
        accountSnapshotLoadedRef.current &&
        persistedApiKeyRef.current === apiKey &&
        previous?.hasApiKey === next.hasApiKey &&
        previous?.authMode === next.authMode &&
        previous?.credentialSource === next.credentialSource &&
        previous?.serverApiKeyId === next.serverApiKeyId &&
        previous?.account?.id === next.account?.id &&
        previous?.storageAvailable === next.storageAvailable;
      accountRef.current = next;
      persistedApiKeyRef.current = apiKey;
      accountSnapshotLoadedRef.current = true;
      hasApiKeyRef.current = next.hasApiKey;
      storageAvailableRef.current = next.storageAvailable;
      setAccount(next);
      if (
        preserveEditor &&
        lastSubmittedApiKeyRef.current !== apiKey &&
        isConclusiveAccountRead(next)
      ) {
        lastSubmittedApiKeyRef.current = null;
      }
      if (!preserveEditor && !sameCredential) {
        lastApiKeyWriteRef.current = null;
        lastSubmittedApiKeyRef.current = null;
        if (apiKeySaveTimer.current) {
          clearTimeout(apiKeySaveTimer.current);
          apiKeySaveTimer.current = null;
        }
        apiKeySaveSequence.current += 1;
        pendingApiKeyFlushRef.current = false;
        const nextInput = isManualOrLegacyCloudCredential(next) ? apiKey : '';
        latestApiKeyInputRef.current = nextInput;
        setApiKeyInput(nextInput);
        setCloudMode(resolveInitialCloudMode(next));
        setValidating(false);
        setErrorMessage(null);
      }
      if (deferredConnectSuccess) {
        const deferred = deferredConnectSuccess;
        deferredConnectSuccess = null;
        const liveAccountMatches =
          isCanopyCloudConnected(next) &&
          !isGuestAccount(next) &&
          next.account?.id === deferred.account.account?.id;
        if (liveAccountMatches) {
          connectAnnouncedRef.current = true;
          setPendingConnectSuccess(deferred);
        }
      }
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    const sequence = ++accountReadSequenceRef.current;
    Promise.all([
      window.api.loadCanopyCloudAccount(),
      window.api.loadCanopyCloudApiKey().catch(() => undefined),
    ])
      .then(([next, apiKey]) => {
        if (cancelled || sequence !== accountReadSequenceRef.current) return;
        applyLoadedAccount(next, apiKey ?? '');
        if (apiKey === undefined && isConclusiveAccountRead(next)) {
          setSecureStorageFailure(unknownSecureStorageFailure('read'));
        }
      })
      .catch(() => {
        if (cancelled) return;
        setCloudMode('oauth');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [applyLoadedAccount]);

  useEffect(() => {
    let cancelled = false;
    const refreshAccount = (): void => {
      const preserveEditor =
        preserveEditorDuringDispatchRef.current ||
        (pendingApiKeyFlushRef.current &&
          (lastApiKeyWriteRef.current?.sequence !==
            apiKeySaveSequence.current ||
            lastApiKeyWriteRef.current?.outcome.state === 'queued'));
      const editSequence = apiKeySaveSequence.current;
      const sequence = ++accountReadSequenceRef.current;
      void Promise.all([
        window.api.loadCanopyCloudAccount(),
        window.api.loadCanopyCloudApiKey(),
      ])
        .then(([next, apiKey]) => {
          if (cancelled || sequence !== accountReadSequenceRef.current) return;
          if (!isConclusiveAccountRead(next)) {
            setSecureStorageFailure(next.secureStorageFailure ?? null);
            return;
          }
          applyLoadedAccount(
            next,
            apiKey,
            preserveEditor || editSequence !== apiKeySaveSequence.current,
          );
        })
        .catch(() => {});
    };
    window.addEventListener(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT, refreshAccount);
    return (): void => {
      cancelled = true;
      window.removeEventListener(
        CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT,
        refreshAccount,
      );
    };
  }, [applyLoadedAccount]);

  const storageAvailable =
    account?.storageAvailable !== false && !secureStorageFailure;
  const hasApiKey = !!account?.hasApiKey;
  const accountInfo = account?.account;
  const apiKeyConnected =
    isManualOrLegacyCloudCredential(account) && !!accountInfo && !errorMessage;
  const oauthConnected =
    account?.credentialSource === 'oauth_desktop' && !!accountInfo;
  const accountUnreadable = account?.read === 'error';
  const busy = oauthPending || disconnecting || repairing || storageRetrying;
  const statusGreen =
    cloudMode === 'oauth' ? oauthConnected && !errorMessage : apiKeyConnected;
  const connected = (oauthConnected || apiKeyConnected) && !errorMessage;

  useEffect(() => {
    if (loading) return;
    onConnectedChange?.(connected);
  }, [connected, loading, onConnectedChange]);

  useEffect(() => {
    if (!pendingConnectSuccess) return;
    setPendingConnectSuccess(null);
    onConnectSuccessRef.current?.(pendingConnectSuccess);
  }, [pendingConnectSuccess]);

  useEffect(() => {
    latestApiKeyInputRef.current = apiKeyInput;
  }, [apiKeyInput]);

  useEffect(() => {
    storageAvailableRef.current = storageAvailable;
  }, [storageAvailable]);

  useEffect(() => {
    hasApiKeyRef.current = hasApiKey;
  }, [hasApiKey]);

  const clearSavedApiKey = useCallback(
    async (sequence: number): Promise<void> => {
      const priorWrite = lastApiKeyWriteRef.current;
      if (
        loading ||
        !storageAvailableRef.current ||
        (!hasApiKeyRef.current &&
          !priorWrite?.candidate &&
          priorWrite?.outcome.state !== 'queued' &&
          priorWrite?.outcome.state !== 'skipped')
      ) {
        if (sequence === apiKeySaveSequence.current) {
          storageRetryActionRef.current = !storageAvailableRef.current
            ? 'api_key'
            : null;
          setValidating(false);
        }
        return;
      }

      setValidating(true);
      setErrorMessage(null);
      setSuccessMessage(null);
      apiKeyWriteInFlightRef.current = sequence;

      try {
        const outcome: { state: 'queued' | 'submitted' | 'skipped' } = {
          state: 'queued',
        };
        const generation = claimCloudCredentialWrite();
        const clearLatest =
          (): Promise<CanopyCloudAccountPublicState | null> => {
            if (
              generation !== cloudCredentialWriteGeneration ||
              sequence !== apiKeySaveSequence.current ||
              latestApiKeyInputRef.current.trim().length > 0
            ) {
              outcome.state = 'skipped';
              return Promise.resolve(null);
            }
            outcome.state = 'submitted';
            lastSubmittedApiKeyRef.current = '';
            return window.api.clearCanopyCloudApiKey();
          };
        const write = priorWrite
          ? priorWrite.settled.then(clearLatest)
          : clearLatest();
        lastApiKeyWriteRef.current = {
          candidate: '',
          sequence,
          outcome,
          settled: write.then(
            () => undefined,
            () => undefined,
          ),
        };
        const next = await write;
        if (!next) return;
        const isLatest =
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim().length === 0;
        if (!isLatest) {
          if (!mountedRef.current && !next.secureStorageFailure) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
          return;
        }

        pendingApiKeyFlushRef.current = false;
        storageRetryActionRef.current = next.secureStorageFailure
          ? 'api_key'
          : null;
        setSecureStorageFailure(next.secureStorageFailure ?? null);
        if (next.secureStorageFailure) return;
        hasApiKeyRef.current = next.hasApiKey;
        if (!mountedRef.current) {
          window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          return;
        }

        setAccount(next);
        dispatchAccountChanged(!isGuestAccount(next));
      } catch {
        if (
          mountedRef.current &&
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim().length === 0
        ) {
          setErrorMessage(
            "Couldn't log in with this key. Check the key and your connection.",
          );
        }
      } finally {
        if (apiKeyWriteInFlightRef.current === sequence) {
          apiKeyWriteInFlightRef.current = null;
        }
        if (
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim().length === 0
        ) {
          setValidating(false);
        }
      }
    },
    [dispatchAccountChanged, loading],
  );

  const saveApiKeyCandidate = useCallback(
    async (candidate: string, sequence: number): Promise<void> => {
      const apiKey = candidate.trim();
      if (loading || !storageAvailableRef.current || apiKey.length === 0) {
        if (sequence === apiKeySaveSequence.current) {
          storageRetryActionRef.current = !storageAvailableRef.current
            ? 'api_key'
            : null;
          setValidating(false);
        }
        return;
      }

      storageRetryActionRef.current = null;
      setValidating(true);
      setErrorMessage(null);
      setSuccessMessage(null);
      apiKeyWriteInFlightRef.current = sequence;

      try {
        const replacingGuest = isGuestAccount(accountRef.current);
        const priorWrite = lastApiKeyWriteRef.current;
        const outcome: { state: 'queued' | 'submitted' | 'skipped' } = {
          state: 'queued',
        };
        const generation = claimCloudCredentialWrite();
        const submitLatest = (): Promise<Awaited<
          ReturnType<typeof window.api.saveCanopyCloudApiKey>
        > | null> => {
          if (
            generation !== cloudCredentialWriteGeneration ||
            sequence !== apiKeySaveSequence.current ||
            latestApiKeyInputRef.current.trim() !== apiKey
          ) {
            outcome.state = 'skipped';
            return Promise.resolve(null);
          }
          outcome.state = 'submitted';
          lastSubmittedApiKeyRef.current = apiKey;
          return window.api.saveCanopyCloudApiKey({ apiKey });
        };
        const write = priorWrite
          ? priorWrite.settled.then(submitLatest)
          : submitLatest();
        lastApiKeyWriteRef.current = {
          candidate: apiKey,
          sequence,
          outcome,
          settled: write.then(
            () => undefined,
            () => undefined,
          ),
        };
        const result = await write;
        if (!result) return;
        const isLatest =
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim() === apiKey;
        if (!isLatest) {
          if (
            !mountedRef.current &&
            !describeCanopyCloudStatus(result.status, result.account)
          ) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
          return;
        }

        pendingApiKeyFlushRef.current = false;
        storageRetryActionRef.current = result.account.secureStorageFailure
          ? 'api_key'
          : null;
        const failure = describeCanopyCloudStatus(
          result.status,
          result.account,
        );
        if (!mountedRef.current) {
          if (!failure) {
            announceConnectSuccess(
              'api_key',
              result.account,
              false,
              replacingGuest,
              replacingGuest ? false : undefined,
            );
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
          return;
        }

        setSecureStorageFailure(result.account.secureStorageFailure ?? null);
        setAccount(result.account);
        if (failure) {
          setErrorMessage(failure.message);
        } else {
          pendingApiKeyFlushRef.current = false;
          hasApiKeyRef.current = result.account.hasApiKey;
          latestApiKeyInputRef.current = apiKey;
          setApiKeyInput(apiKey);
          dispatchAccountChanged(true);
          announceConnectSuccess(
            'api_key',
            result.account,
            false,
            replacingGuest,
            replacingGuest ? false : undefined,
          );
        }
      } catch {
        if (
          mountedRef.current &&
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim() === apiKey
        ) {
          setErrorMessage(
            "Couldn't log in with this key. Check the key and your connection.",
          );
        }
      } finally {
        if (apiKeyWriteInFlightRef.current === sequence) {
          apiKeyWriteInFlightRef.current = null;
        }
        if (
          sequence === apiKeySaveSequence.current &&
          latestApiKeyInputRef.current.trim() === apiKey
        ) {
          setValidating(false);
        }
      }
    },
    [announceConnectSuccess, dispatchAccountChanged, loading],
  );

  const scheduleApiKeySave = useCallback(
    (next: string): void => {
      if (apiKeySaveTimer.current) {
        clearTimeout(apiKeySaveTimer.current);
      }
      pendingApiKeyFlushRef.current = true;
      const sequence = apiKeySaveSequence.current + 1;
      apiKeySaveSequence.current = sequence;
      if (next.trim().length === 0) {
        setErrorMessage(null);
        setSuccessMessage(null);
        if (
          !hasApiKeyRef.current &&
          apiKeyWriteInFlightRef.current === null &&
          lastApiKeyWriteRef.current?.outcome.state !== 'queued' &&
          lastApiKeyWriteRef.current?.outcome.state !== 'skipped'
        ) {
          pendingApiKeyFlushRef.current = false;
          setValidating(false);
          return;
        }
        setValidating(true);
        apiKeySaveTimer.current = setTimeout(() => {
          apiKeySaveTimer.current = null;
          void clearSavedApiKey(sequence);
        }, TOKEN_SAVE_DEBOUNCE_MS);
        return;
      }

      setValidating(true);
      setErrorMessage(null);
      setSuccessMessage(null);
      apiKeySaveTimer.current = setTimeout(() => {
        apiKeySaveTimer.current = null;
        void saveApiKeyCandidate(next, sequence);
      }, TOKEN_SAVE_DEBOUNCE_MS);
    },
    [clearSavedApiKey, saveApiKeyCandidate],
  );

  useEffect(() => {
    mountedRef.current = true;
    return (): void => {
      mountedRef.current = false;
      const debounced = apiKeySaveTimer.current !== null;
      if (apiKeySaveTimer.current) {
        clearTimeout(apiKeySaveTimer.current);
        apiKeySaveTimer.current = null;
      }
      if (!autoSaveApiKeyRef.current) return;
      const pendingApiKey = latestApiKeyInputRef.current.trim();
      const sequence = apiKeySaveSequence.current;
      const isLatest = (): boolean =>
        sequence === apiKeySaveSequence.current &&
        latestApiKeyInputRef.current.trim() === pendingApiKey;
      const settle = (): void => {
        if (debounced && isLatest()) setValidating(false);
      };
      if (!pendingApiKeyFlushRef.current || !storageAvailableRef.current) {
        if (debounced && !storageAvailableRef.current) {
          storageRetryActionRef.current = 'api_key';
        }
        settle();
        return;
      }

      const priorWrite = lastApiKeyWriteRef.current;
      if (lastSubmittedApiKeyRef.current === pendingApiKey) {
        settle();
        return;
      }
      if (
        priorWrite?.candidate === pendingApiKey &&
        ((priorWrite.outcome.state === 'submitted' &&
          lastSubmittedApiKeyRef.current !== null) ||
          ((priorWrite.outcome.state === 'queued' ||
            priorWrite.outcome.state === 'skipped') &&
            priorWrite.sequence === apiKeySaveSequence.current))
      ) {
        settle();
        return;
      }
      const generation = claimCloudCredentialWrite();
      const flush = async (): Promise<void> => {
        if (generation !== cloudCredentialWriteGeneration) return;
        if (pendingApiKey.length > 0) {
          const result = await window.api.saveCanopyCloudApiKey({
            apiKey: pendingApiKey,
          });
          const failure = describeCanopyCloudStatus(
            result.status,
            result.account,
          );
          if (!failure) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
          if (isLatest()) {
            pendingApiKeyFlushRef.current = false;
            if (failure) setErrorMessage(failure.message);
          }
        } else if (hasApiKeyRef.current || priorWrite) {
          const next = await window.api.clearCanopyCloudApiKey();
          if (!next.secureStorageFailure) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
          }
          if (isLatest()) pendingApiKeyFlushRef.current = false;
        }
      };
      void (priorWrite ? priorWrite.settled.then(flush) : flush())
        .catch(() => {})
        .finally(settle);
    };
  }, []);

  const handleApiKeyInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>): void => {
      const next = e.target.value;
      claimCloudCredentialWrite();
      latestApiKeyInputRef.current = next;
      setApiKeyInput(next);
      if (!autoSaveApiKeyRef.current) {
        if (validating) {
          apiKeySaveSequence.current += 1;
          pendingApiKeyFlushRef.current = false;
          setValidating(false);
        }
        setErrorMessage(null);
        return;
      }
      scheduleApiKeySave(next);
    },
    [scheduleApiKeySave, validating],
  );

  const handleSubmitApiKey = useCallback(async (): Promise<void> => {
    const candidate = apiKeyInput.trim();
    if (
      loading ||
      !storageAvailable ||
      validating ||
      busy ||
      activeOauthAttemptRef.current !== null
    ) {
      return;
    }
    if (candidate.length === 0) return;
    if (apiKeySaveTimer.current) {
      clearTimeout(apiKeySaveTimer.current);
      apiKeySaveTimer.current = null;
    }
    pendingApiKeyFlushRef.current = true;
    const sequence = apiKeySaveSequence.current + 1;
    apiKeySaveSequence.current = sequence;
    await saveApiKeyCandidate(candidate, sequence);
  }, [
    apiKeyInput,
    loading,
    storageAvailable,
    validating,
    busy,
    saveApiKeyCandidate,
  ]);

  const handleCloudModeChange = useCallback(
    (next: CanopyCloudUiMode): void => {
      if (
        next === cloudMode ||
        oauthPending ||
        disconnecting ||
        apiKeyWriteInFlightRef.current !== null
      ) {
        return;
      }
      setErrorMessage(null);
      setSuccessMessage(null);
      setCloudMode(next);
    },
    [cloudMode, oauthPending, disconnecting],
  );

  const cancelPendingApiKeySave = useCallback((): void => {
    if (apiKeySaveTimer.current) {
      clearTimeout(apiKeySaveTimer.current);
      apiKeySaveTimer.current = null;
    }
    claimCloudCredentialWrite();
    apiKeySaveSequence.current += 1;
    pendingApiKeyFlushRef.current = false;
    storageRetryActionRef.current = null;
    lastApiKeyWriteRef.current = null;
    lastSubmittedApiKeyRef.current = null;
    if (apiKeyWriteInFlightRef.current === null) {
      setValidating(false);
    }
  }, []);

  const runSignInStep = useCallback(
    async (
      request: CanopyCloudSignInRequest,
    ): Promise<AccountSignInStepOutcome> => {
      if (
        !storageAvailableRef.current ||
        activeOauthAttemptRef.current !== null ||
        disconnecting ||
        apiKeyWriteInFlightRef.current !== null
      ) {
        return { outcome: 'cancelled' };
      }
      const attempt = oauthAttemptSequenceRef.current + 1;
      oauthAttemptSequenceRef.current = attempt;
      activeOauthAttemptRef.current = attempt;
      oauthCancelRequestedAttemptRef.current = null;
      storageRetryActionRef.current = null;
      setOauthPending(true);
      setErrorMessage(null);
      setSuccessMessage(null);
      const prior = accountRef.current;
      const upgradingGuest = isGuestAccount(prior);
      if (accountSignInStepSignsIn(request)) cancelPendingApiKeySave();
      const replacingManual =
        !upgradingGuest && isManualOrLegacyCloudCredential(prior);
      try {
        const result = await window.api.canopyCloudSignInStep(request);
        if (activeOauthAttemptRef.current !== attempt) {
          return { outcome: 'cancelled' };
        }
        if (result.outcome !== 'signed_in') {
          return result;
        }
        if (!mountedRef.current) {
          if (!describeCanopyCloudStatus(result.status, result.account)) {
            window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
            announceConnectSuccess(
              'oauth',
              result.account,
              replacingManual,
              upgradingGuest,
              result.guestDataMerged,
            );
          }
          return { outcome: 'signed_in' };
        }
        storageRetryActionRef.current = result.account.secureStorageFailure
          ? 'oauth'
          : null;
        const failure = describeCanopyCloudStatus(
          result.status,
          result.account,
        );
        setSecureStorageFailure(result.account.secureStorageFailure ?? null);
        setAccount(result.account);
        hasApiKeyRef.current = result.account.hasApiKey;
        if (failure) {
          return { outcome: 'failed', message: failure.message };
        }
        pendingApiKeyFlushRef.current = false;
        setApiKeyInput('');
        if (replacingManual) {
          setSuccessMessage('Your saved API key was replaced by this login.');
        }
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        announceConnectSuccess(
          'oauth',
          result.account,
          replacingManual,
          upgradingGuest,
          result.guestDataMerged,
        );
        return { outcome: 'signed_in' };
      } catch (error: unknown) {
        const failure = describeSignInFailure(
          error,
          `Couldn't finish logging in to ${cloudName}.`,
        );
        if (
          failure.cancelled ||
          !mountedRef.current ||
          activeOauthAttemptRef.current !== attempt ||
          oauthCancelRequestedAttemptRef.current === attempt
        ) {
          return { outcome: 'cancelled' };
        }
        return { outcome: 'failed', message: failure.message };
      } finally {
        if (activeOauthAttemptRef.current === attempt) {
          activeOauthAttemptRef.current = null;
          if (
            mountedRef.current &&
            oauthCancelRequestedAttemptRef.current === attempt
          ) {
            setErrorMessage(null);
          }
          setOauthPending(false);
          if (oauthCancelRequestedAttemptRef.current === attempt) {
            oauthCancelRequestedAttemptRef.current = null;
          }
          if (oauthCancelInFlightAttemptRef.current === attempt) {
            oauthCancelInFlightAttemptRef.current = null;
          }
        }
      }
    },
    [announceConnectSuccess, cloudName, disconnecting, cancelPendingApiKeySave],
  );

  const handleStartOAuthLogin = useCallback(async (): Promise<void> => {
    if (oauthPending) return;
    const outcome = await runSignInStep({ method: 'browser' });
    if (outcome.outcome === 'failed' && mountedRef.current) {
      setErrorMessage(outcome.message);
    }
  }, [oauthPending, runSignInStep]);

  const handleDisconnect = useCallback(async (): Promise<void> => {
    if (disconnecting) return;
    setDisconnecting(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    cancelPendingApiKeySave();
    try {
      const next = await window.api.disconnectCanopyCloudAccount();
      connectAnnouncedRef.current = false;
      if (!mountedRef.current) {
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        return;
      }
      pendingApiKeyFlushRef.current = false;
      hasApiKeyRef.current = next.hasApiKey;
      setAccount(next);
      setApiKeyInput('');
      window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
    } catch {
      if (mountedRef.current) {
        setErrorMessage(`Couldn't sign out of ${cloudName}.`);
      }
    } finally {
      setDisconnecting(false);
    }
  }, [cloudName, disconnecting, cancelPendingApiKeySave]);

  const resetUnreadableAccount = useCallback(async (): Promise<boolean> => {
    if (repairingRef.current) return false;
    repairingRef.current = true;
    setRepairing(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    cancelPendingApiKeySave();
    try {
      const result = await window.api.resetUnreadableCanopyCloudAccount();
      connectAnnouncedRef.current = false;
      if (!mountedRef.current) {
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        return true;
      }
      pendingApiKeyFlushRef.current = false;
      hasApiKeyRef.current = result.account.hasApiKey;
      accountRef.current = result.account;
      setAccount(result.account);
      setApiKeyInput('');
      setCloudMode(resolveInitialCloudMode(result.account));
      if (result.status === 'reset') {
        setSuccessMessage('Saved login reset. Log in again.');
      }
      window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
      return true;
    } catch (error: unknown) {
      reportClientAppError(error);
      if (mountedRef.current) {
        setErrorMessage(
          "Couldn't reset the saved login. Close other copies of the app, then try again.",
        );
      }
      return false;
    } finally {
      repairingRef.current = false;
      setRepairing(false);
    }
  }, [cancelPendingApiKeySave]);

  const handleCancelOAuthLogin = useCallback(async (): Promise<boolean> => {
    const attempt = activeOauthAttemptRef.current;
    if (attempt === null) return false;
    if (oauthCancelInFlightAttemptRef.current === attempt) return true;
    oauthCancelInFlightAttemptRef.current = attempt;
    oauthCancelRequestedAttemptRef.current = attempt;
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      await window.api.cancelCanopyCloudOAuthLogin();
    } catch {
      if (activeOauthAttemptRef.current === attempt) {
        oauthCancelRequestedAttemptRef.current = null;
      }
    } finally {
      if (oauthCancelInFlightAttemptRef.current === attempt) {
        oauthCancelInFlightAttemptRef.current = null;
      }
    }
    return true;
  }, []);

  const retrySecureStorage = useCallback(async (): Promise<void> => {
    if (storageRetrying || oauthPending || validating) return;
    setStorageRetrying(true);
    const retryAction = storageRetryActionRef.current;
    try {
      const next = await window.api.loadCanopyCloudAccount();
      if (
        !isConclusiveAccountRead(next) ||
        !next.storageAvailable ||
        next.secureStorageFailure
      ) {
        setSecureStorageFailure(
          next.secureStorageFailure ?? unavailableSecureStorageFailure('read'),
        );
        return;
      }
      const key = await window.api.loadCanopyCloudApiKey();
      applyLoadedAccount(next, key, true);
      storageRetryActionRef.current = null;
      setErrorMessage(null);
      if (retryAction) {
        if (retryAction === 'api_key') {
          const sequence = ++apiKeySaveSequence.current;
          if (latestApiKeyInputRef.current.trim()) {
            await saveApiKeyCandidate(latestApiKeyInputRef.current, sequence);
          } else {
            await clearSavedApiKey(sequence);
          }
        } else {
          await handleStartOAuthLogin();
        }
      } else {
        dispatchAccountChanged(true);
      }
    } catch {
      setErrorMessage('Couldn’t check secure storage. Try again.');
    } finally {
      setStorageRetrying(false);
    }
  }, [
    storageRetrying,
    oauthPending,
    validating,
    applyLoadedAccount,
    saveApiKeyCandidate,
    clearSavedApiKey,
    handleStartOAuthLogin,
    dispatchAccountChanged,
  ]);

  return {
    cloudName,
    account,
    accountInfo,
    loading,
    mode: cloudMode,
    setMode: handleCloudModeChange,
    apiKeyInput,
    handleApiKeyInputChange,
    apiKeyVisible,
    setApiKeyVisible,
    validating,
    oauthPending,
    disconnecting,
    accountUnreadable,
    repairing,
    errorMessage,
    successMessage,
    storageAvailable,
    secureStorageFailure,
    retrySecureStorage,
    storageRetrying,
    apiKeyConnected,
    oauthConnected,
    busy,
    statusGreen,
    connected,
    connectCompletionPending: pendingConnectSuccess !== null,
    handleStartOAuthLogin,
    runSignInStep,
    handleCancelOAuthLogin,
    handleDisconnect,
    handleSubmitApiKey,
    resetUnreadableAccount,
  };
}
