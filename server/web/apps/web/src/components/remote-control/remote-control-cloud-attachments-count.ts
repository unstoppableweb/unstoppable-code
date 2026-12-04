'use client';

/**
 * Per-chat attachment count published by the cloud Attachments body and read
 * by the Activity panel header, which renders desktop's `1 file` / `9 files`
 * subtitle (`useAttachmentsHeaderChrome`).
 *
 * The header lives outside the section body, and only the body issues the
 * list request, so the count travels through a browser-local store rather
 * than a second fetch. Keying it by chat means a chat switch reads the new
 * chat's count immediately — the previous chat's number can never be painted
 * under the new chat's title while its list is still loading.
 */

import { useContext, useEffect, useSyncExternalStore } from 'react';
import {
  useWebCoreReadKey,
  WebCoreCloudChatsContext,
} from '@/components/chat/web-core-cloud-chat-thread';
import { useGuestGate } from '@/components/guest-gate';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  CloudAttachmentRequestError,
  listCloudAttachmentRows,
} from '@/lib/cloud-client/cloud-attachments';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

const fileCountByChat = new Map<string, number>();
/**
 * Chats with a resolve request in flight, by the connection read key it was
 * sent under; see {@link useEnsureCloudAttachmentCount}.
 */
const inFlightChats = new Map<string, number | 'refused' | null>();
const listeners = new Set<() => void>();

/** Records a chat's resolved attachment count and wakes the header. */
export function publishCloudAttachmentFileCount(
  chatId: string,
  count: number,
): void {
  if (fileCountByChat.get(chatId) === count) return;
  fileCountByChat.set(chatId, count);
  for (const listener of listeners) listener();
}

/** Test-only reset so a module-level count cannot leak between cases. */
export function resetCloudAttachmentFileCounts(): void {
  fileCountByChat.clear();
  inFlightChats.clear();
  for (const listener of listeners) listener();
}

function subscribeCloudAttachmentFileCounts(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/**
 * Whether a failed attachment list is an ANSWER ("you may not see this chat's
 * attachments, or it has none") rather than a transient fault.
 *
 * Only the former settles the chat as resolved-and-empty. `403`/`404` are the
 * non-member and missing-chat cases the rail is designed around; `410` is a
 * chat that is gone for good. A `5xx`, a timeout, or a network error is not an
 * answer and must leave the chat unresolved so the decision is held rather
 * than made wrongly and cached forever.
 *
 * `401` is deliberately absent. It is what an ANONYMOUS GUEST gets — the route
 * default-denies `isAnonymous` and returns the signed-out response so a guest
 * session is not confirmed — but it is equally what an EXPIRED SESSION gets,
 * and those need opposite treatment: the guest is genuinely empty, while the
 * expired session may have attachments and must not have its rail collapsed.
 * A status code cannot tell them apart, so guest-ness is read from the
 * request-scoped session fact by both publishers instead, and a bare `401`
 * stays transient. See {@link useEnsureCloudAttachmentCount}.
 */
export function isSettledEmptyAttachmentFailure(error: unknown): boolean {
  if (!(error instanceof CloudAttachmentRequestError)) return false;
  return error.status === 403 || error.status === 404 || error.status === 410;
}

function resolvedOf(externalChatId: string | undefined): boolean {
  // No cloud chat means there is no attachment list to wait for, so the
  // question is already answered: resolved, and empty. Reporting `false` here
  // would be indistinguishable from "still loading" while nothing is loading —
  // no publisher exists for an absent id — which permanently HELD the two
  // consumers that read this: the grid's auto-collapse (`if (!resolved)
  // return;`) and the mobile panel button (shown while unresolved). A cloud
  // worktree with no chat selected yet would therefore never collapse its
  // empty rail and never hide its button.
  if (externalChatId === undefined) return true;
  return fileCountByChat.has(externalChatId);
}

function fileCountOf(externalChatId: string | undefined): number {
  return externalChatId === undefined
    ? 0
    : (fileCountByChat.get(externalChatId) ?? 0);
}

/**
 * `1 file` / `9 files` for the section header, or `undefined` at zero so an
 * empty section carries no subtitle at all, exactly as desktop does.
 *
 * @param chatId the sidebar-namespaced chat id (`cloud:<externalId>`).
 */
export function useCloudAttachmentCountSubtitle(
  chatId: string | undefined,
): string | undefined {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const count = useSyncExternalStore(
    subscribeCloudAttachmentFileCounts,
    () => fileCountOf(externalChatId),
    () => 0,
  );
  if (count <= 0) return undefined;
  return `${String(count)} file${count === 1 ? '' : 's'}`;
}

/**
 * Whether this chat's attachment list has SETTLED — map membership, not a
 * non-zero count. The body publishes on failure as well as on success
 * (`remote-control-cloud-attachments-section.tsx`), so a guest whose list 404s is
 * resolved-and-empty rather than permanently pending.
 *
 * "No cloud chat here" (`chatId` absent, or not a `cloud:` id) is likewise
 * SETTLED, not pending: nothing will ever publish for an id that does not
 * exist, so reporting it as unresolved would hold the consumers below forever.
 *
 * The Activity rail's auto-collapse reads this to distinguish "nothing here"
 * from "not known yet", and must hold its decision while this is `false`.
 *
 * @param chatId the sidebar-namespaced chat id (`cloud:<externalId>`).
 */
export function useCloudAttachmentsResolved(
  chatId: string | undefined,
): boolean {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  return useSyncExternalStore(
    subscribeCloudAttachmentFileCounts,
    () => resolvedOf(externalChatId),
    // Server render has no browser-local store, so a real chat is not resolved
    // yet. An absent chat is answered without one, and returning the same value
    // the client's first paint returns keeps the two in agreement.
    () => externalChatId === undefined,
  );
}

/**
 * Resolves this chat's attachment count when nothing else will.
 *
 * The section body is normally the only publisher, but on mobile the Activity
 * panel lives behind a drawer and is UNMOUNTED until the user opens it — and
 * the toolbar button that opens it is exactly what needs the answer. Without
 * this, {@link useCloudAttachmentsResolved} would stay permanently `false` for
 * a cloud chat and the button could never make its hide/show decision, so the
 * empty rail would keep its route on mobile forever.
 *
 * Enable it only where the body cannot run; a mounted body publishes the same
 * value through the same map. Deduped on map membership AND an in-flight set,
 * so a remount mid-request does not issue a second one.
 *
 * A TRANSIENT failure deliberately publishes nothing, which leaves the chat
 * unresolved — the safe direction, since the consumers hold rather than act
 * wrongly. Note there is no automatic retry: the deps are unchanged, so nothing
 * re-triggers this effect. Recovery is a remount, a chat switch, or the section
 * body running — which happens on its own on the grid, but on mobile only if
 * the user opens the drawer (the button stays visible precisely so they can).
 *
 * @param chatId the sidebar-namespaced chat id (`cloud:<externalId>`).
 */
export function useEnsureCloudAttachmentCount(
  chatId: string | undefined,
  enabled: boolean,
): void {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  // A guest has no attachments by construction, and the route default-denies
  // them with 401 (`resolveCurrentSessionUser`, which returns the signed-out
  // response so a guest session is not confirmed). That status is deliberately
  // NOT in `isSettledEmptyAttachmentFailure` — an expired session returns it
  // too, and publishing zero for that would collapse the rail of a user who
  // does have attachments. So guest-ness must come from the request-scoped
  // session fact instead, exactly as the section body reads it. Without this
  // the guest's list 401s, is classified transient, and the chat never
  // resolves: the rail never collapses and the mobile button never hides.
  const { isGuest } = useGuestGate();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  // A count a dropped connection left unresolved reads again once it's back,
  // or over the route once the connection is refused for good.
  const webCoreReadKey = useWebCoreReadKey(webCore);
  useEffect(() => {
    if (!enabled || externalChatId === undefined) return;
    if (fileCountByChat.has(externalChatId)) return;
    if (isGuest) {
      // The empty list is the truthful answer, and it needs no round-trip.
      publishCloudAttachmentFileCount(externalChatId, 0);
      return;
    }
    const readKey = webCoreReadKey;
    // A read sent under an older key neither blocks this one nor answers.
    if (
      inFlightChats.has(externalChatId) &&
      inFlightChats.get(externalChatId) === readKey
    )
      return;
    inFlightChats.set(externalChatId, readKey);
    const current = (): boolean =>
      inFlightChats.has(externalChatId) &&
      inFlightChats.get(externalChatId) === readKey;
    // Deliberately NOT abortable. The count is keyed by chat in a module-scoped
    // map, so an in-flight answer belongs to the chat rather than to whichever
    // consumer happened to ask — cancelling it on unmount throws away a result
    // every future consumer still wants.
    //
    // Aborting also made the in-flight dedupe unsound: `abort()` is synchronous
    // but the release below runs in `.finally()`, a microtask later. A remount
    // (React StrictMode does this on the very first render) or a chat switch
    // away-and-back re-ran this effect in between, saw the id still marked
    // in flight, and returned. Nothing re-triggered it afterwards — `[enabled,
    // externalChatId]` were unchanged — so the chat stayed unresolved for the
    // life of the page and the feature silently stopped working. Letting the
    // request settle keeps "in flight" true exactly while a request is running.
    void listCloudAttachmentRows({ chatId: externalChatId, webCore })
      .then(
        (rows) => {
          if (current())
            publishCloudAttachmentFileCount(externalChatId, rows.length);
        },
        (error: unknown) => {
          if (!current()) return;
          if (!isSettledEmptyAttachmentFailure(error)) {
            // A TRANSIENT failure is not an answer. Publishing zero here would
            // mark the chat resolved-and-empty on the strength of a 500 or a
            // dropped connection, and on mobile that hides the Activity button
            // — which is the only thing that mounts the section body, the only
            // other publisher. The chat would be stuck until a page reload.
            // Leaving it unresolved HOLDS the button instead, so the user can
            // still open the drawer and let the body resolve it properly.
            return;
          }
          // An authorization or not-found answer is a SETTLED empty list,
          // matching the section body: the rail may collapse rather than stay
          // expanded around an error card forever.
          publishCloudAttachmentFileCount(externalChatId, 0);
        },
      )
      .finally(() => {
        if (current()) inFlightChats.delete(externalChatId);
      });
  }, [enabled, externalChatId, isGuest, webCore, webCoreReadKey]);
}
