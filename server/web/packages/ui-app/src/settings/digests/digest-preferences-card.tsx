'use client';

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import type { ReactNode } from 'react';
import {
  DelayedLoadingPlaceholder,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import { parseDigestPreferences } from '@canopy/protocol/digests';
import { SettingsCard } from '@canopy/ui-shared/components/settings/SettingsCard';
import {
  DEFAULT_DIGEST_PREFERENCES,
  type DigestPreferencesValue,
} from './digest-format';
import {
  DigestCadenceList,
  DigestPreferencesCardSkeleton,
  DigestPreferencesFooter,
  type DigestAnchorField,
  type DigestCadenceField,
} from './digest-preferences-skeleton';
import { SettingsOperationError } from '@canopy/protocol/settings';
import {
  SETTINGS_LOAD_ERROR_COPY,
  useSettingsErrorCopy,
  type SettingsFailure,
} from '../errors';
import { useSettingsClient } from '../host';
import {
  ACCOUNT_DIGEST_OWNER,
  readDigestPreferences,
  updateDigestPreferences,
  type DigestOwner,
} from './digest-api';

const SAVE_ACTION = 'save digest settings';
const SAVE_ERROR_COPY = `Couldn't ${SAVE_ACTION}. Try again.`;

export interface DigestPreferencesError extends SettingsFailure {
  readonly retryLoad: boolean;
}

export interface DigestPreferencesCardProps {
  owner: DigestOwner;
  title: string;
  description: string;
  testIdPrefix: string;
  footer?: ReactNode;
  knownAvailable?: boolean;
}

function parsePreferences(value: unknown): DigestPreferencesValue | null {
  return parseDigestPreferences(value);
}

function isUnavailable(error: unknown): boolean {
  return (
    error instanceof SettingsOperationError &&
    (error.status === 404 || error.status === 403)
  );
}

export interface DigestPreferencesController {
  readonly available: boolean;
  readonly loading: boolean;
  readonly resolved: boolean;
  readonly preferences: DigestPreferencesValue;
  readonly savingField: string | null;
  readonly error: DigestPreferencesError | null;
  readonly retryLoad: () => void;
  readonly save: (
    next: DigestPreferencesValue,
    savingKey: string,
  ) => Promise<void>;
}

export function useDigestPreferences(
  owner: DigestOwner,
): DigestPreferencesController {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('digests');
  const organizationId =
    owner.kind === 'organization' ? owner.organizationId : null;
  const [available, setAvailable] = useState(true);
  const [loading, setLoading] = useState(true);
  const [resolved, setResolved] = useState(false);
  const [preferences, setPreferences] = useState<DigestPreferencesValue>(
    DEFAULT_DIGEST_PREFERENCES,
  );
  const [savingField, setSavingField] = useState<string | null>(null);
  const [error, setError] = useState<DigestPreferencesError | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mounted = useRef(true);
  const savesRef = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const saves = savesRef.current;
    const current = (): boolean => active && saves === savesRef.current;
    const loadOwner: DigestOwner =
      organizationId === null
        ? ACCOUNT_DIGEST_OWNER
        : { kind: 'organization', organizationId };
    const load = async (): Promise<void> => {
      try {
        const result = await readDigestPreferences(client, loadOwner);
        if (!current()) return;
        const parsed = parsePreferences(result);
        if (parsed) {
          setPreferences(parsed);
          setResolved(true);
          setError(null);
          setAvailable(true);
        } else {
          setError({ copy: SETTINGS_LOAD_ERROR_COPY, retryLoad: true });
        }
      } catch (loadError) {
        if (!current()) return;
        if (isUnavailable(loadError)) {
          setAvailable(false);
          return;
        }
        setError({ ...errorCopy.loadFailure(loadError), retryLoad: true });
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, errorCopy, loadAttempt, organizationId]);

  const retryLoad = useCallback((): void => {
    setError(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const save = useCallback(
    async (next: DigestPreferencesValue, savingKey: string): Promise<void> => {
      if (!resolved) return;
      const previous = preferences;
      setPreferences(next);
      setSavingField(savingKey);
      setError(null);
      try {
        const result = await updateDigestPreferences(client, owner, next);
        savesRef.current += 1;
        if (!mounted.current) return;
        const parsed = parsePreferences(result);
        if (!parsed) {
          setPreferences(previous);
          setError({ copy: SAVE_ERROR_COPY, retryLoad: false });
          return;
        }
        setPreferences(parsed);
      } catch (saveError) {
        if (!mounted.current) return;
        if (isUnavailable(saveError)) {
          setAvailable(false);
          return;
        }
        setPreferences(previous);
        setError({
          ...errorCopy.actionFailure(saveError, { action: SAVE_ACTION }),
          retryLoad: false,
        });
      } finally {
        setSavingField(null);
      }
    },
    [client, errorCopy, owner, preferences, resolved],
  );

  return {
    available,
    loading,
    resolved,
    preferences,
    savingField,
    error,
    retryLoad,
    save,
  };
}

export function DigestPreferencesCard({
  owner,
  title,
  description,
  testIdPrefix,
  footer,
  knownAvailable = false,
}: DigestPreferencesCardProps): JSX.Element | null {
  const {
    available,
    loading,
    resolved,
    preferences,
    savingField,
    error,
    retryLoad,
    save,
  } = useDigestPreferences(owner);

  const handleToggle = useCallback(
    (field: DigestCadenceField): void => {
      void save({ ...preferences, [field]: !preferences[field] }, field);
    },
    [preferences, save],
  );

  const handleAnchorChange = useCallback(
    (field: DigestAnchorField, rawValue: string): void => {
      const parsedValue = Number.parseInt(rawValue, 10);
      if (!Number.isInteger(parsedValue)) return;
      void save({ ...preferences, [field]: parsedValue }, field);
    },
    [preferences, save],
  );

  if (!available) return null;
  if (loading) {
    return knownAvailable ? (
      <DelayedLoadingPlaceholder>
        <DigestPreferencesCardSkeleton
          title={title}
          description={description}
          testIdPrefix={testIdPrefix}
          footer={footer}
        />
      </DelayedLoadingPlaceholder>
    ) : null;
  }

  return (
    <SettingsCard
      title={title}
      subtitle={description}
      testId={`${testIdPrefix}-digest-preferences`}
    >
      <ErrorBanner
        errorSource="digest-preferences-card"
        error={error?.copy}
        details={error?.details}
        onRetry={error?.retryLoad === true ? retryLoad : undefined}
      />

      <DigestCadenceList
        preferences={preferences}
        resolved={resolved}
        saving={savingField !== null}
        testIdPrefix={testIdPrefix}
        onToggle={handleToggle}
        onAnchorChange={handleAnchorChange}
      />

      {footer ? (
        <DigestPreferencesFooter>{footer}</DigestPreferencesFooter>
      ) : null}
    </SettingsCard>
  );
}
