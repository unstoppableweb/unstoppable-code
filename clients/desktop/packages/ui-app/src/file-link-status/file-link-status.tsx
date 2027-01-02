import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  cloudSandboxNotAwakeFromDetails,
  sandboxStatusOf,
} from '@canopy/protocol/cloud-session';
import { cloudSandboxStatusCopy } from '../cloud-sandbox-status/cloud-sandbox-status-copy';

export type FileLinkFailure =
  | { readonly kind: 'refused' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-awake'; readonly message: string }
  | { readonly kind: 'outside' }
  | { readonly kind: 'outside-folder' }
  | { readonly kind: 'not-allowed' }
  | { readonly kind: 'no-handler' }
  | { readonly kind: 'link-failed' }
  | { readonly kind: 'failed' };

export const REFUSED_FILE_LINK_CODES: readonly string[] = [
  'worker.filesystem.link.outsideRoots',
  'worker.filesystem.link.symlinkEscape',
];

export const MISSING_FILE_LINK_CODE = 'worker.filesystem.link.notFound';

const UNSUPPORTED_FILE_LINK_CODE = 'worker.filesystem.link.unsupported';

export interface FileLinkRefusal {
  readonly code?: string;
  readonly details?: unknown;
}

export function classifyFileLinkRefusal(
  refusal: FileLinkRefusal,
): FileLinkFailure {
  const notAwake = cloudSandboxNotAwakeFromDetails(refusal.details);
  if (notAwake !== null)
    return {
      kind: 'not-awake',
      message: cloudSandboxStatusCopy(
        sandboxStatusOf(notAwake, false).kind,
        null,
        { wake: false, tryAgain: false },
      ).copy,
    };
  if (refusal.code === MISSING_FILE_LINK_CODE) return { kind: 'missing' };
  if (refusal.code === UNSUPPORTED_FILE_LINK_CODE)
    return { kind: 'link-failed' };
  if (
    refusal.code !== undefined &&
    REFUSED_FILE_LINK_CODES.includes(refusal.code)
  )
    return { kind: 'refused' };
  return { kind: 'failed' };
}

export function fileLinkFailureText(failure: FileLinkFailure): string {
  switch (failure.kind) {
    case 'not-awake':
      return failure.message;
    case 'missing':
      return 'File not found';
    case 'refused':
      return "This file isn't in the task's folder";
    case 'outside':
      return "Outside this chat's folder";
    case 'outside-folder':
      return 'This link goes to a folder';
    case 'not-allowed':
      return "Couldn't open this kind of file from a chat";
    case 'no-handler':
      return "Couldn't find an app for this link";
    case 'link-failed':
      return "Couldn't open this link";
    case 'failed':
      return "Couldn't open file";
  }
}

const FAILURE_KEY = 'fileLinkFailure';

export function withFileLinkFailure<E extends object>(
  error: E,
  failure: FileLinkFailure,
): E {
  return Object.assign(error, { [FAILURE_KEY]: failure });
}

export function fileLinkFailureOf(error: unknown): FileLinkFailure | null {
  if (typeof error !== 'object' || error === null || !(FAILURE_KEY in error))
    return null;
  const failure: unknown = Reflect.get(error, FAILURE_KEY);
  if (typeof failure !== 'object' || failure === null || !('kind' in failure))
    return null;
  switch (failure.kind) {
    case 'refused':
    case 'missing':
    case 'outside':
    case 'outside-folder':
    case 'not-allowed':
    case 'no-handler':
    case 'link-failed':
    case 'failed':
      return { kind: failure.kind };
    case 'not-awake':
      return 'message' in failure && typeof failure.message === 'string'
        ? { kind: 'not-awake', message: failure.message }
        : null;
    default:
      return null;
  }
}

export function isDeadFileLink(failure: FileLinkFailure | null): boolean {
  return (
    failure?.kind === 'missing' ||
    failure?.kind === 'refused' ||
    failure?.kind === 'link-failed'
  );
}

export async function fileLinkTargetOrNull<T>(
  resolving: Promise<T | null>,
): Promise<T | null> {
  try {
    return await resolving;
  } catch (error) {
    if (isDeadFileLink(fileLinkFailureOf(error))) return null;
    throw error;
  }
}

export interface FileLinkDefaultAppAction {
  readonly onOpen: () => void;
  readonly opening: boolean;
  readonly label?: string;
}

export function FileLinkStatus({
  failure,
  defaultApp,
  children,
}: {
  readonly failure: FileLinkFailure | null;
  readonly defaultApp?: FileLinkDefaultAppAction;
  readonly children: ReactNode;
}): JSX.Element {
  if (failure === null) return <>{children}</>;
  return (
    <span
      className="inline-flex max-w-full flex-wrap items-baseline gap-2"
      data-testid="file-link-group"
    >
      {children}
      <span
        role="status"
        className="text-xs fg-secondary"
        data-testid="file-link-status"
        data-file-link-failure={failure.kind}
      >
        {fileLinkFailureText(failure)}
      </span>
      {(failure.kind === 'outside' || failure.kind === 'outside-folder') &&
      defaultApp !== undefined ? (
        <span className="text-xs">
          <Button
            variant="link"
            data-testid="file-link-open-default-app"
            disabled={defaultApp.opening}
            aria-busy={defaultApp.opening || undefined}
            onClick={defaultApp.onOpen}
          >
            {defaultApp.label ?? 'Open in default app'}
          </Button>
        </span>
      ) : null}
    </span>
  );
}
