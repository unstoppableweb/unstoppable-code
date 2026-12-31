import type { JSX, ReactNode } from 'react';
import { CheckIcon } from '../icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { useInAccountRow } from './AccountRowDetails';
import { DetailFact, DetailFactList } from './DetailFact';
import { Disclosure } from '../primitives/Disclosure';
import { Notice } from '../primitives/Notice';
import { Stack } from '../primitives/Stack';

const SIGNED_IN_STATUSES = new Set(['Connected', 'Signed in']);

interface PluginAccountConnectionProps {
  status: string;
  connected?: boolean;
  description?: string;
  actions?: ReactNode;
  children?: ReactNode;
  availability?: ReactNode;
}

export function PluginAccountConnection({
  status,
  connected = SIGNED_IN_STATUSES.has(status),
  description,
  actions,
  children,
  availability,
}: PluginAccountConnectionProps): JSX.Element {
  const inAccountRow = useInAccountRow();
  return (
    <Stack gap="block" className="min-w-0">
      <section
        data-testid="plugin-account-connection"
        aria-label="Connection"
        className="flex min-w-0 flex-col gap-1"
      >
        {inAccountRow && actions === undefined ? null : (
          <DetailFactList>
            <DetailFact label="Connection">
              <span
                className="inline-flex items-center gap-1.5"
                aria-live="polite"
              >
                {connected && (
                  <CheckIcon
                    size={14}
                    className="fg-success"
                    aria-hidden="true"
                  />
                )}
                {status}
              </span>
              {description && (
                <span className="text-pretty text-xs fg-tertiary">
                  {description}
                </span>
              )}
              {actions && (
                <span className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
                  {actions}
                </span>
              )}
            </DetailFact>
          </DetailFactList>
        )}
        {children && (
          <div className="flex min-w-0 flex-col gap-2 empty:hidden">
            {children}
          </div>
        )}
      </section>
      {availability}
    </Stack>
  );
}

interface PluginConnectionNoticeProps {
  error: string;
  guidance?: string;
  checkingStatus?: boolean;
}

export function PluginConnectionNotice({
  error,
  guidance,
  checkingStatus = false,
}: PluginConnectionNoticeProps): JSX.Element {
  const untrusted = error.includes('endpoints are not trusted');
  const title = checkingStatus
    ? 'Connection status unavailable'
    : untrusted
      ? 'Login unavailable'
      : 'Couldn’t connect';
  const message =
    guidance ??
    (checkingStatus
      ? 'Reopen this plugin to check its connection again.'
      : untrusted
        ? 'Login setup couldn’t be verified. Update the plugin or contact its publisher.'
        : 'Login didn’t finish. Try connecting again.');
  return (
    <Notice
      errorSource="plugin-connection-title"
      intent="destructive"
      title={title}
      detailGap="inline"
      detail={
        !guidance ? (
          <Disclosure
            label="Technical details"
            dataTestId="plugin-connection-technical-details"
          >
            <p
              className={`whitespace-pre-wrap break-words font-mono ${REPLAY_BLOCK_CLASS}`}
            >
              {error}
            </p>
          </Disclosure>
        ) : undefined
      }
    >
      {message}
    </Notice>
  );
}
