import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import {
  sharedBotSecretMessage,
  type SharedBotSummary,
} from '@canopy/protocol/bots';
import type {
  BotShareInclude,
  BotSharePublishResponse,
  BotShareState,
  BotShareView,
} from '@canopy/desktop-shared/lib/bot-share';
import {
  ShareConflictError,
  SharePublicLinkRefusedError,
  deriveExistingShare,
  existingShareLoadFailure,
  type ShareResourceExistingShare,
  type ShareResourceOutcome,
  type ShareResourceScope,
  type ShareResourceShareInput,
} from '@canopy/ui-app/sharing';
import {
  BOT_SHARE_COPY,
  BotShareIncludedList,
  SharedBotPreview,
} from '@canopy/ui-app/bots';
import { Button, Notice } from '@canopy/ui-shared/components';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  DesktopShareResourceDialog,
  loadDesktopShareAccount,
  subscribeDesktopAccountChanged,
} from '@/components/shared/share/DesktopShareResourceDialog';

const SHARE_SCOPES: readonly ShareResourceScope[] = [
  'team',
  'organization',
  'public',
];
const NOUN = 'Bot';
// Retry is offered only after a share whose link failed, which pins its
// version; without one there is nothing to retry from here.
const RETRY_UNAVAILABLE = 'Close and reopen Share to try again.';
// Main's own words for a share with nobody signed in.
const SIGNED_OUT = 'Log in to share Bots.';

interface ShareBotDialogProps {
  readonly botId: string;
  readonly botName: string;
  readonly onClose: () => void;
  readonly onOpenAccountSettings: () => void;
}

function remoteSummary(state: BotShareState | null): SharedBotSummary | null {
  return state?.remote.status === 'ok' ? state.remote.summary : null;
}

/**
 * A refused share, as the panel expects it: thrown with main's message. A
 * cloud copy that moved since the review (every 409) is
 * `changed_elsewhere`, whose message asks for another review.
 */
function throwRefusal(
  response: Extract<BotSharePublishResponse, { ok: false }>,
): never {
  throw new Error(response.message);
}

/**
 * Rule P: what the person reviews before a share goes ahead, the preview,
 * the cloud copy it would change (its content, revision and public link)
 * and, rule N (c), the account signed in (the share's author) and, rule N,
 * the share shown. A confirmation counts only for the review it was opened
 * on, so an account change, or a refresh that shows another share (a Stop
 * refused as changed elsewhere), closes it: Stop sharing never stops a
 * share the person didn't confirm.
 */
function reviewRevisionOf(
  state: BotShareState | null,
  accountId: string | null | undefined,
  shownShareId: string | undefined,
): string | undefined {
  if (state === null || accountId === undefined) return undefined;
  const summary = remoteSummary(state);
  return JSON.stringify([
    accountId,
    shownShareId ?? null,
    state.currentContentHash,
    state.remote.status,
    summary?.contentHash ?? null,
    summary?.updatedAt ?? null,
    summary?.publicShare?.externalId ?? null,
  ]);
}

/**
 * A share this computer recorded while no cloud read shows it: one main
 * confirmed saved whose public link was refused, or, part 1 rule Q, a
 * create whose reply was lost and that isn't confirmed yet (its record
 * holds the id the keyed create gives it). It stays a share, in the
 * audience it was recorded with, with Stop sharing. Publishing, Publish
 * update and the link wait for a fresh cloud read.
 */
function recordedShareFallback(view: BotShareView): ShareResourceExistingShare {
  return {
    audience: view.audience,
    publishedAt: view.publishedAt,
    ...(view.audience === 'public' ? { publicLinkStale: true } : {}),
  };
}

/**
 * The panel's view of this computer's share. A saved record is a live share
 * (rule E), shown with its cloud audience. Rule L: a public link is created
 * only by the link step right after the person confirms Anyone with the link
 * in this dialog (or that step's pinned Retry). So a cloud copy with no
 * public link reads as its cloud audience (private, Team or Organization),
 * whatever the local record asked for: a link whose step failed, whose reply
 * was lost or that was removed elsewhere is never shown as a link to
 * publish, and Publish update only updates the copy. A public link comes
 * back only through Anyone with the link and its confirmation.
 */
function existingShareOf(
  state: BotShareState | null,
  savedShare: BotShareView | null,
): ShareResourceExistingShare | undefined {
  const summary = remoteSummary(state);
  if (state === null || summary === null) {
    const recorded = savedShare ?? state?.share ?? null;
    if (recorded === null) return undefined;
    // The cloud can't be read (offline) or the share is another account's:
    // a confirmed public link this computer recorded still shows, with
    // Copy link, as the share as it was last confirmed.
    const known = state?.share ?? null;
    if (
      known !== null &&
      known.link !== null &&
      known.audience === 'public' &&
      known.sharedBotId === recorded.sharedBotId &&
      (state?.remote.status === 'unavailable' ||
        state?.remote.status === 'other_account')
    )
      return {
        audience: 'public',
        publishedAt: known.publishedAt,
        link: { url: known.link, kind: 'public' },
        unpublishedChanges: false,
      };
    return recordedShareFallback(recorded);
  }
  const link = state.share?.link ?? null;
  return (
    deriveExistingShare({
      ...summary,
      link:
        link === null
          ? null
          : {
              url: link,
              kind: state.share?.audience === 'public' ? 'public' : 'scoped',
            },
      unpublishedChanges: state.changedSinceShared,
    }) ??
    (state.share === null
      ? undefined
      : {
          audience: summary.shareScope,
          publishedAt: state.share.publishedAt,
        })
  );
}

/**
 * Share a Bot (CAN-9525) on the common share dialog. Main builds and screens
 * the shared copy from the Bot's own files; this dialog only shows what it
 * would send, lets the person pick the audience and whether plugins go
 * along, and asks main to share, re-share or stop. Share sends the hash of
 * the preview the person saw; main refuses anything else (rule D).
 */
export function ShareBotDialog({
  botId,
  botName,
  onClose,
  onOpenAccountSettings,
}: ShareBotDialogProps): JSX.Element {
  const [state, setState] = useState<BotShareState | null>(null);
  // Rule N (c): the signed-in account the review is under; undefined while
  // it loads, null when nobody is signed in.
  const [accountId, setAccountId] = useState<string | null | undefined>(
    undefined,
  );
  const [include, setInclude] = useState<BotShareInclude | null>(null);
  // Rule T: the person's latest Plugins choice. A refresh after a share or
  // stop reads with it, never with the choice captured when that began.
  const latestInclude = useRef<BotShareInclude | null>(null);
  const loaded = useRef(false);
  // Each read's number: only the latest read's answer is shown, so an older
  // answer can't put back a Plugins choice the person changed since.
  const latestRead = useRef(0);
  // Bumped to check the share again (the panel remounts and runs a new
  // preflight) after Forget, or after a stop the cloud couldn't confirm.
  const [checkGeneration, setCheckGeneration] = useState(0);
  // A share main confirmed saved (it landed, or its public link was
  // refused): Stop sharing stays offered even when the refresh after it
  // fails. Only a newer read (`load`) or a Stop replaces it.
  const [savedShare, setSavedShare] = useState<BotShareView | null>(null);
  // Rule R2 (part 1): the version a share whose link failed published, the
  // preview's hash, the revision main answered and its public link (the
  // reviewed row's, or none for a new one). Retry pins only that version; a
  // newer one saved elsewhere is refused as changed elsewhere. Rule N: and
  // the share and account it was confirmed for.
  const pinnedLink = useRef<{
    readonly sharedBotId: string;
    readonly accountId: string;
    readonly contentHash: string;
    readonly updatedAt: string;
    readonly publicShareId: string | null;
  } | null>(null);

  const load = useCallback(
    async (next?: BotShareInclude): Promise<BotShareState> => {
      latestRead.current += 1;
      const read = latestRead.current;
      const result = await window.api.bots.shareGetState({
        botId,
        ...(next === undefined ? {} : { include: next }),
      });
      if (read === latestRead.current) {
        setState(result);
        // A read is this computer's record now: a saved share it no longer
        // holds (rule Q′: a pending create the cloud reports stopped) is
        // gone, so the Bot shows as not shared.
        setSavedShare((saved) =>
          saved !== null && saved.sharedBotId !== result.share?.sharedBotId
            ? null
            : saved,
        );
        setInclude(result.include);
        latestInclude.current = result.include;
      }
      return result;
    },
    [botId],
  );

  // A refresh after a share, retry or stop: the latest Plugins choice; a
  // failed refresh only leaves the panel's last view.
  const refresh = useCallback(async (): Promise<void> => {
    await load(latestInclude.current ?? undefined).catch((error: unknown) => {
      reportClientAppError(error);
    });
  }, [load]);

  // Rule N (c): the account the review is under. A change closes an open
  // confirmation (the review revision moves), drops a pinned link retry and
  // reads the share again under the new account.
  useEffect(() => {
    let cancelled = false;
    let shown: string | null | undefined;
    const readAccount = (): void => {
      void loadDesktopShareAccount().then(
        (account) => {
          if (cancelled) return;
          const next = account?.id ?? null;
          if (shown !== undefined && shown !== next) {
            pinnedLink.current = null;
            void refresh();
          }
          shown = next;
          setAccountId(next);
        },
        (error: unknown) => {
          reportClientAppError(error);
          // Unknown account: no confirmation counts, and Share refuses.
          if (cancelled) return;
          shown = null;
          setAccountId(null);
        },
      );
    };
    readAccount();
    const unsubscribe = subscribeDesktopAccountChanged(readAccount);
    return (): void => {
      cancelled = true;
      unsubscribe();
    };
  }, [refresh]);

  const preflight = useCallback(
    async (assertCurrent?: () => void) => {
      try {
        const result = await load();
        assertCurrent?.();
        loaded.current = true;
        // Rule Q″: an earlier Share that didn't finish couldn't be cancelled
        // yet, so whether the Bot is shared is unknown. Main's message, with
        // Try again (which reads, and so cancels, again); Stop sharing
        // stays, naming the recorded share.
        if (result.earlierShareFailure !== undefined)
          return {
            status: 'blocked',
            errorSource: 'bot-share-earlier-share-failure',
            message: result.earlierShareFailure.message,
            action: { label: 'Try again', retry: true },
          } as const;
        // Another account's share: a known, read-only state, not a load
        // failure. Main's message; no Try again (only signing in to that
        // account changes it) and no write controls.
        if (result.remote.status === 'other_account')
          return {
            status: 'blocked',
            tone: 'info',
            message: result.remote.message,
          } as const;
        // The cloud copy couldn't be read: don't offer a share that may
        // replace it blind.
        if (result.remote.status === 'unavailable')
          return existingShareLoadFailure(NOUN);
        // Rule E: the cloud's "not found" may only mean this account lost
        // access, so the share may be live. The record stays until the
        // person deliberately forgets it.
        if (result.remote.status === 'unconfirmed')
          return {
            status: 'blocked',
            tone: 'info',
            message: BOT_SHARE_COPY.unconfirmedShare,
            action: {
              label: BOT_SHARE_COPY.forgetShare,
              onClick: (): void => {
                // Rule N: only the record this check showed.
                void window.api.bots
                  .shareStop({
                    botId,
                    expectedSharedBotId: result.share?.sharedBotId ?? null,
                    forget: true,
                  })
                  .catch((error: unknown) => {
                    reportClientAppError(error);
                  })
                  .finally(() => setCheckGeneration((value) => value + 1));
              },
            },
          } as const;
        return { status: 'ready' } as const;
      } catch (error: unknown) {
        reportClientAppError(error);
        return existingShareLoadFailure(NOUN, error);
      }
    },
    [botId, load],
  );

  // Plugins or routines on or off changes what Share sends: check it again.
  const onIncludeChange = useCallback(
    (next: BotShareInclude): void => {
      setInclude(next);
      latestInclude.current = next;
      // A failed check keeps the last preview; Share builds and screens the
      // copy again in main, so nothing unchecked is sent.
      void load(next).catch((error: unknown) => {
        reportClientAppError(error);
      });
    },
    [load],
  );

  useEffect(
    () => (): void => {
      loaded.current = false;
    },
    [],
  );

  const share = useCallback(
    async (input: ShareResourceShareInput): Promise<ShareResourceOutcome> => {
      if (
        state === null ||
        include === null ||
        accountId === undefined ||
        input.scope === 'private'
      )
        throw new Error(BOT_SHARE_COPY.loading);
      if (accountId === null) throw new Error(SIGNED_OUT);
      // Rule V: the cloud copy the person reviewed, content and revision.
      // Rule N: the share it is, and the account the review is under.
      const reviewed = remoteSummary(state);
      const previewContentHash = state.currentContentHash;
      // Rule U′: an update never creates. Publish update names the share
      // whose cloud copy this dialog loaded; with none loaded (the check
      // failed, or the share is gone) it is refused here, and main refuses
      // a named share that is no longer this computer's.
      const updated = state.share?.sharedBotId;
      if (input.update === true && (reviewed === null || updated == null)) {
        await refresh();
        throw new ShareConflictError();
      }
      input.assertAllowed?.();
      const response = await window.api.bots.sharePublish({
        botId,
        audience: input.scope,
        ...(input.teamId === undefined ? {} : { teamId: input.teamId }),
        ...(input.organizationId === undefined
          ? {}
          : { organizationId: input.organizationId }),
        include,
        ...(reviewed === null
          ? {}
          : {
              expectedContentHash: reviewed.contentHash,
              expectedUpdatedAt: reviewed.updatedAt,
              expectedPublicShareId: reviewed.publicShare?.externalId ?? null,
              expectedSharedBotId: updated ?? reviewed.id,
            }),
        ...(input.update === true ? { update: true } : {}),
        expectedAccountId: accountId,
        // The preview the person saw. With Plugins just toggled and its
        // check still running, this is the older preview's: main refuses it
        // and the fresh preview is reviewed first.
        previewContentHash,
      });
      if (!response.ok) {
        if (response.savedShare !== undefined)
          setSavedShare(response.savedShare);
        // The Bot, or its cloud copy, changed since its preview: show the
        // new one, warnings included, before anything is shared. A partial
        // result (the copy saved, its link refused) shows the saved share
        // with Stop sharing. Rule P: the refreshed review closes the public
        // confirmation, so nothing goes ahead until it is confirmed again.
        if (
          response.reason === 'content_changed' ||
          response.reason === 'changed_elsewhere' ||
          response.savedShare !== undefined
        )
          await refresh();
        // Rule E: the cloud's "not found" may only mean this account lost
        // access. Check again, so the panel offers Forget this share. An
        // unconfirmed link on a share main saved (part 1) is a live,
        // recorded share: its message and Stop sharing are enough.
        if (
          response.reason === 'unconfirmed' &&
          response.savedShare === undefined
        )
          setCheckGeneration((value) => value + 1);
        throwRefusal(response);
      }
      // The share landed. It is the saved share until a newer read replaces
      // it (`load`), so a failed refresh still leaves Stop sharing for it.
      setSavedShare(response.share);
      pinnedLink.current = response.publicLinkFailed
        ? {
            sharedBotId: response.share.sharedBotId,
            accountId,
            contentHash: previewContentHash,
            updatedAt: response.share.publishedAt,
            publicShareId: reviewed?.publicShare?.externalId ?? null,
          }
        : null;
      await refresh();
      return {
        ...(response.share.link === null
          ? {}
          : { shareUrl: response.share.link }),
        ...(response.publicLinkFailed ? { publicLinkFailed: true } : {}),
      };
    },
    [accountId, botId, include, refresh, state],
  );

  // Rule D: only the link step, for the version the failed share published.
  const retryPublicLink =
    useCallback(async (): Promise<ShareResourceOutcome> => {
      const pinned = pinnedLink.current;
      if (pinned === null) throw new Error(RETRY_UNAVAILABLE);
      const response = await window.api.bots.sharePublish({
        botId,
        retryPublicLink: true,
        expectedSharedBotId: pinned.sharedBotId,
        expectedAccountId: pinned.accountId,
        expectedContentHash: pinned.contentHash,
        expectedUpdatedAt: pinned.updatedAt,
        expectedPublicShareId: pinned.publicShareId,
      });
      if (!response.ok) {
        // The pinned version is gone, or its link refused for good.
        if (
          response.reason === 'changed_elsewhere' ||
          response.savedShare !== undefined
        )
          pinnedLink.current = null;
        if (response.savedShare !== undefined)
          setSavedShare(response.savedShare);
        if (
          response.reason === 'changed_elsewhere' ||
          response.savedShare !== undefined
        )
          await refresh();
        // The cloud refused the link for good: the saved share
        // stays with Stop sharing; another Retry can't help.
        if (response.savedShare !== undefined)
          throw new SharePublicLinkRefusedError(response.message);
        throwRefusal(response);
      }
      if (!response.publicLinkFailed) pinnedLink.current = null;
      await refresh();
      return {
        ...(response.share.link === null
          ? {}
          : { shareUrl: response.share.link }),
        ...(response.publicLinkFailed ? { publicLinkFailed: true } : {}),
      };
    }, [botId, refresh]);

  // Rule N: Stop names the share the dialog shows; a record replaced since
  // is refused as changed elsewhere and the share is read again.
  const shownShareId = state?.share?.sharedBotId ?? savedShare?.sharedBotId;
  const stopSharing = useCallback(async (): Promise<void> => {
    const response = await window.api.bots.shareStop({
      botId,
      expectedSharedBotId: shownShareId ?? null,
    });
    if (!response.ok) {
      // Check again: an unconfirmed share then offers Forget this share.
      if (response.reason === 'unconfirmed')
        setCheckGeneration((value) => value + 1);
      if (response.reason === 'changed_elsewhere') await refresh();
      throw new Error(response.message);
    }
    setSavedShare(null);
    await refresh();
  }, [botId, refresh, shownShareId]);

  const summary = remoteSummary(state);
  const existingShare = existingShareOf(state, savedShare);
  const blocked = state?.screening.blocked ?? [];
  const firstBlocked = blocked[0];
  // Only the recorded share's fallback shows (rule Q: a create not yet
  // confirmed, too): no publish or link until a fresh cloud read.
  const savedShareOnly =
    summary === null && (savedShare !== null || state?.share != null);
  const reviewRevision = reviewRevisionOf(state, accountId, shownShareId);

  return (
    <DesktopShareResourceDialog
      key={checkGeneration}
      resourceNoun={NOUN}
      testIdPrefix="share-bot"
      scopes={SHARE_SCOPES}
      // A shared Bot is a copy people add (S5) and update (S7), but it has
      // no Customize landing, so it opts into Publish update on its own.
      publishesUpdates
      subtitle={botName}
      // Rule T: a share or update counts for the preview it published; a
      // newer preview (Plugins toggled) offers Publish update again.
      {...(state === null ? {} : { contentRevision: state.currentContentHash })}
      notes={
        <>
          {/* Rule Q″: the read cancelled an earlier Share that didn't
              finish; the Bot reads as not shared, with Share available. */}
          {state?.notice === 'earlier_share_cancelled' ? (
            <Notice
              intent="attention"
              data-testid="share-bot-earlier-share-cancelled"
            >
              {BOT_SHARE_COPY.earlierShareCancelled}
            </Notice>
          ) : null}
          <p
            className="text-s fg-secondary"
            data-testid="share-bot-never-shared"
          >
            {BOT_SHARE_COPY.neverShared}
          </p>
        </>
      }
      {...(reviewRevision === undefined ? {} : { reviewRevision })}
      // Rule N (c′): the audience options must be this account's too.
      {...(accountId === undefined ? {} : { accountId })}
      shareDisabled={
        state === null || firstBlocked !== undefined || savedShareOnly
      }
      {...(firstBlocked !== undefined
        ? {
            shareDisabledReason: (
              <span data-testid="share-bot-blocked">
                {sharedBotSecretMessage(firstBlocked)}
              </span>
            ),
          }
        : savedShareOnly
          ? {
              // Rule Q″: main's words when an earlier Share that didn't
              // finish couldn't be cancelled yet, with Try again from the
              // latest read, a refresh after Share too (it checks again,
              // which reads, and so cancels, again).
              shareDisabledReason: (
                <span className="flex flex-col items-start gap-2">
                  <span data-testid="share-bot-saved-share-unread">
                    {state?.earlierShareFailure?.message ??
                      `The existing ${NOUN} share could not be loaded.`}
                  </span>
                  {state?.earlierShareFailure === undefined ? null : (
                    <Button
                      type="button"
                      variant="secondary"
                      size="compact"
                      data-testid="share-bot-earlier-share-retry"
                      onClick={(): void =>
                        setCheckGeneration((value) => value + 1)
                      }
                    >
                      Try again
                    </Button>
                  )}
                </span>
              ),
            }
          : {})}
      // A path or email warning shows without expanding Includes, on a first
      // share and on Publish update alike; it doesn't block either.
      includesNeedAttention={
        state !== null &&
        include !== null &&
        (state.screening.warnings.length > 0 || blocked.length > 0)
      }
      extraOptions={
        state === null || include === null ? null : (
          <div className="flex flex-col gap-4">
            {/* What people you share with see (CAN-9526): the same preview
                as the Bot's web page and the install modal. */}
            <SharedBotPreview
              document={state.document}
              authorUsername={null}
              variant="share-dialog"
            />
            <BotShareIncludedList
              instructions={state.document.instructions}
              pluginCount={state.document.plugins.length}
              includePlugins={include.plugins}
              onIncludePluginsChange={(plugins): void =>
                onIncludeChange({ ...include, plugins })
              }
              routineCount={state.document.routines.length}
              includeRoutines={include.routines}
              onIncludeRoutinesChange={(routines): void =>
                onIncludeChange({ ...include, routines })
              }
              excluded={state.excluded}
              blocked={blocked}
              warnings={state.screening.warnings}
            />
          </div>
        )
      }
      preflight={preflight}
      {...(existingShare ? { existingShare } : {})}
      share={share}
      retryPublicLink={retryPublicLink}
      {...(state?.remote.status !== 'other_account' &&
      (summary?.canDelete === true ||
        state?.share != null ||
        savedShare !== null)
        ? {
            stopSharing: {
              body: `The link stops working and people lose access. Your ${NOUN} stays as it is.`,
              onStop: stopSharing,
            },
          }
        : {})}
      onClose={onClose}
      onOpenAccountSettings={onOpenAccountSettings}
    />
  );
}
