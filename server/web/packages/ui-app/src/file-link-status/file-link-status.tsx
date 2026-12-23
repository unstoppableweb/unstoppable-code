import type { JSX, ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import {
  cloudSandboxNotAwakeFromDetails,
  sandboxStatusOf,
} from '@canopy/protocol/cloud-session';
import { cloudSandboxStatusCopy } from '../cloud-sandbox-status/cloud-sandbox-status-copy';

/**
 * Why a cloud chat's file link didn't open, as desktop and web both say it
 * (CAN-6658, CAN-6648, CAN-6665).
 *
 * - `refused`: the link names nothing inside the task's folder. This is a
 *   security boundary: the set of answers that refuse is pinned in the golden
 *   and must not widen.
 * - `missing`: inside the folder, but no such file.
 * - `not-awake`: the task's sandbox is asleep (or expired, or failed to
 *   start), with the project state Files shows.
 * - `outside`: a local document outside the chat's folder, which the in-app
 *   viewer never opens; its host may offer to open it in its default app
 *   (CAN-10318).
 * - `not-allowed`: not something a chat opens in its default app (a script,
 *   an app, a folder or a web page).
 * - `no-handler`: no app on this computer opens the link.
 * - `link-failed`: an app link the OS didn't open; it can be tried again.
 * - `failed`: anything else; the link stays retryable.
 */
export type FileLinkFailure =
  | { readonly kind: 'refused' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-awake'; readonly message: string }
  | { readonly kind: 'outside' }
  | { readonly kind: 'not-allowed' }
  | { readonly kind: 'no-handler' }
  | { readonly kind: 'link-failed' }
  | { readonly kind: 'failed' };

/** The web core's link refusals that name nothing inside the task's folder. */
export const REFUSED_FILE_LINK_CODES: readonly string[] = [
  'worker.filesystem.link.outsideRoots',
  'worker.filesystem.link.symlinkEscape',
  'worker.filesystem.link.unsupported',
];

/** The web core's answer for a link inside the task's folder to no file. */
export const MISSING_FILE_LINK_CODE = 'worker.filesystem.link.notFound';

/** A `worker.filesystem.link.resolve` failure, as the web core sends it. */
export interface FileLinkRefusal {
  readonly kind: string;
  readonly code?: string;
  readonly details?: unknown;
}

/**
 * What a `worker.filesystem.link.resolve` failure means for the link. A
 * resolve that names no file is `refused` too; its host decides that, since
 * it holds the answer.
 */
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
  if (
    refusal.kind === 'not_found' ||
    (refusal.code !== undefined &&
      REFUSED_FILE_LINK_CODES.includes(refusal.code))
  )
    return { kind: 'refused' };
  return { kind: 'failed' };
}

/** What a link that didn't open says beside it. */
export function fileLinkFailureText(failure: FileLinkFailure): string {
  switch (failure.kind) {
    case 'not-awake':
      return failure.message;
    case 'missing':
      return 'File not found';
    case 'refused':
      return "This file isn't in the task's folder";
    // Says why it didn't open here; the Open in default app action beside it
    // is the way out.
    case 'outside':
      return "Outside this chat's folder";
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

/**
 * Marks `error` with why a link didn't open, so a host's rejection carries
 * it to the shared link. Returns the same error.
 */
export function withFileLinkFailure<E extends object>(
  error: E,
  failure: FileLinkFailure,
): E {
  return Object.assign(error, { [FAILURE_KEY]: failure });
}

/** The reason a rejection carries, or null for an unmarked one. */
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

/**
 * A link resolve for something other than opening the link, such as listing
 * a turn's files: a missing file is no target, as before CAN-6665 marked it
 * for the link, never a failure. Any other rejection still rejects.
 */
export async function fileLinkTargetOrNull<T>(
  resolving: Promise<T | null>,
): Promise<T | null> {
  try {
    return await resolving;
  } catch (error) {
    if (fileLinkFailureOf(error)?.kind === 'missing') return null;
    throw error;
  }
}

/** Opening a link in this computer's default app, offered by its host. */
export interface FileLinkDefaultAppAction {
  readonly onOpen: () => void;
  readonly opening: boolean;
}

/**
 * A link, and why it didn't open beside it. The two form one inline group
 * with an 8px gap that may wrap as a unit in its paragraph; a link with no
 * failure renders alone, unchanged. A host that can open an `outside`
 * document in its default app passes `defaultApp`, which shows Open in
 * default app after the reason: a second, deliberate click, never the
 * link's own (CAN-10318).
 */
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
      {failure.kind === 'outside' && defaultApp !== undefined ? (
        <span className="text-xs">
          <Button
            variant="link"
            data-testid="file-link-open-default-app"
            disabled={defaultApp.opening}
            aria-busy={defaultApp.opening || undefined}
            onClick={defaultApp.onOpen}
          >
            Open in default app
          </Button>
        </span>
      ) : null}
    </span>
  );
}
