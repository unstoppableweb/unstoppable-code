import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  applyBotShareFixes,
  type SharedBotSummary,
} from '@canopy/protocol/bots';
import type {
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
  BotPublishChanges,
  BotShareContents,
  botShareCanShare,
  botShareProblems,
  SHARE_EVERYTHING,
  type BotShareFixPort,
} from '@canopy/ui-app/bots';
import type { BotGlyph as BotGlyphValue } from '@canopy/protocol/bot-glyph';
import { brandText } from '@/lib/brand';
import { BotGlyph, Button, Notice } from '@canopy/ui-shared/components';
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
const RETRY_UNAVAILABLE = 'Close and reopen Share to try again.';
const SIGNED_OUT = 'Log in to share Bots.';

interface ShareBotDialogProps {
  readonly botId: string;
  readonly botName: string;
  readonly botGlyph?: BotGlyphValue;
  readonly botDescription?: string | null;
  readonly onClose: () => void;
  readonly onOpenAccountSettings: () => void;
}

function remoteSummary(state: BotShareState | null): SharedBotSummary | null {
  return state?.remote.status === 'ok' ? state.remote.summary : null;
}

function throwRefusal(
  response: Extract<BotSharePublishResponse, { ok: false }>,
): never {
  throw new Error(response.message);
}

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

function recordedShareFallback(view: BotShareView): ShareResourceExistingShare {
  return {
    audience: view.audience,
    publishedAt: view.publishedAt,
    ...(view.audience === 'public' ? { publicLinkStale: true } : {}),
  };
}

function existingShareOf(
  state: BotShareState | null,
  savedShare: BotShareView | null,
): ShareResourceExistingShare | undefined {
  const summary = remoteSummary(state);
  if (state === null || summary === null) {
    const recorded = savedShare ?? state?.share ?? null;
    if (recorded === null) return undefined;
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

export function ShareBotDialog({
  botId,
  botName,
  botGlyph,
  botDescription,
  onClose,
  onOpenAccountSettings,
}: ShareBotDialogProps): JSX.Element {
  const [state, setState] = useState<BotShareState | null>(null);
  const [accountId, setAccountId] = useState<string | null | undefined>(
    undefined,
  );
  const loaded = useRef(false);
  const latestRead = useRef(0);
  const [checkGeneration, setCheckGeneration] = useState(0);
  const [savedShare, setSavedShare] = useState<BotShareView | null>(null);
  const pinnedLink = useRef<{
    readonly sharedBotId: string;
    readonly accountId: string;
    readonly contentHash: string;
    readonly updatedAt: string;
    readonly publicShareId: string | null;
  } | null>(null);

  const load = useCallback(async (): Promise<BotShareState> => {
    latestRead.current += 1;
    const read = latestRead.current;
    const result = await window.api.bots.shareGetState({
      botId,
      include: SHARE_EVERYTHING,
    });
    if (read === latestRead.current) {
      setState(result);
      setSavedShare((saved) =>
        saved !== null && saved.sharedBotId !== result.share?.sharedBotId
          ? null
          : saved,
      );
    }
    return result;
  }, [botId]);

  const refresh = useCallback(async (): Promise<void> => {
    await load().catch((error: unknown) => {
      reportClientAppError(error);
    });
  }, [load]);

  const shownRef = useRef<string | null>(null);
  shownRef.current = state?.document.instructions ?? null;
  const fix = useMemo((): BotShareFixPort | undefined => {
    const bots = window.api?.bots;
    if (bots === undefined) return undefined;
    const save = async (
      revision: string,
      content: string,
    ): Promise<'saved' | 'changed' | 'failed'> => {
      try {
        await bots.saveSettings({
          botId,
          kind: 'instructions',
          content,
          revision,
        });
        return 'saved';
      } catch (error) {
        reportClientAppError(error);
        const now = await bots
          .loadSettings({ botId })
          .catch((readError: unknown) => {
            reportClientAppError(readError);
            return null;
          });
        return now !== null && now.instructions.revision !== revision
          ? 'changed'
          : 'failed';
      }
    };
    return {
      request: (lines) =>
        bots.shareFixLines({
          requestId: crypto.randomUUID(),
          botId,
          lines: [...lines],
        }),
      apply: async (revision, proposals) => {
        const shown = shownRef.current;
        let outcome: 'saved' | 'changed' | 'failed' = 'changed';
        try {
          if (shown !== null && applyBotShareFixes(shown, proposals) !== null) {
            const current = (await bots.loadSettings({ botId })).instructions;
            const next =
              current.revision === revision
                ? applyBotShareFixes(current.content, proposals)
                : null;
            if (next !== null) outcome = await save(revision, next);
          }
        } finally {
          await refresh();
        }
        return outcome;
      },
    };
  }, [botId, refresh]);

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
        if (result.earlierShareFailure !== undefined)
          return {
            status: 'blocked',
            errorSource: 'bot-share-earlier-share-failure',
            message: result.earlierShareFailure.message,
            action: { label: 'Try again', retry: true },
          } as const;
        if (result.remote.status === 'other_account')
          return {
            status: 'blocked',
            tone: 'info',
            message: result.remote.message,
          } as const;
        if (result.remote.status === 'unavailable')
          return existingShareLoadFailure(NOUN);
        if (result.remote.status === 'unconfirmed')
          return {
            status: 'blocked',
            tone: 'info',
            message: BOT_SHARE_COPY.unconfirmedShare,
            action: {
              label: BOT_SHARE_COPY.forgetShare,
              onClick: (): void => {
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
        accountId === undefined ||
        input.scope === 'private'
      )
        throw new Error(BOT_SHARE_COPY.loading);
      if (accountId === null) throw new Error(SIGNED_OUT);
      const reviewed = remoteSummary(state);
      const previewContentHash = state.currentContentHash;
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
        include: state.include,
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
        previewContentHash,
      });
      if (!response.ok) {
        if (response.savedShare !== undefined)
          setSavedShare(response.savedShare);
        if (
          response.reason === 'content_changed' ||
          response.reason === 'changed_elsewhere' ||
          response.savedShare !== undefined
        )
          await refresh();
        if (
          response.reason === 'unconfirmed' &&
          response.savedShare === undefined
        )
          setCheckGeneration((value) => value + 1);
        throwRefusal(response);
      }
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
    [accountId, botId, refresh, state],
  );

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

  const shownShareId = state?.share?.sharedBotId ?? savedShare?.sharedBotId;
  const stopSharing = useCallback(async (): Promise<void> => {
    const response = await window.api.bots.shareStop({
      botId,
      expectedSharedBotId: shownShareId ?? null,
    });
    if (!response.ok) {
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
  const problems = useMemo(
    () => (state === null ? [] : botShareProblems(state.screening)),
    [state],
  );
  const canShare = botShareCanShare(problems);
  const savedShareOnly =
    summary === null && (savedShare !== null || state?.share != null);
  const reviewRevision = reviewRevisionOf(state, accountId, shownShareId);
  const glyph = state === null ? botGlyph : state.document.glyph;
  const description =
    state === null ? botDescription : state.document.description;

  return (
    <DesktopShareResourceDialog
      key={checkGeneration}
      resourceNoun={NOUN}
      testIdPrefix="share-bot"
      scopes={SHARE_SCOPES}
      publishesUpdates
      {...(state === null
        ? {}
        : {
            publishChanges: (
              <BotPublishChanges
                published={state.published}
                current={state.document}
              />
            ),
          })}
      subtitle={botName}
      copy={{
        emptyState: `Connect your ${brandText.appName} Cloud account to share a copy of this Bot.`,
      }}
      {...(glyph
        ? {
            titleIcon: (
              <BotGlyph value={glyph} sidebarBotId={botId} size="sm" />
            ),
          }
        : {})}
      {...(description ? { titleDescription: description } : {})}
      {...(state === null ? {} : { contentRevision: state.currentContentHash })}
      {...(state?.notice === 'earlier_share_cancelled'
        ? {
            notes: (
              <Notice
                intent="attention"
                data-testid="share-bot-earlier-share-cancelled"
              >
                {BOT_SHARE_COPY.earlierShareCancelled}
              </Notice>
            ),
          }
        : {})}
      {...(reviewRevision === undefined ? {} : { reviewRevision })}
      {...(accountId === undefined ? {} : { accountId })}
      shareDisabled={state === null || !canShare || savedShareOnly}
      {...(!canShare
        ? {
            shareDisabledReason: (
              <span data-testid="share-bot-blocked">
                {BOT_SHARE_COPY.fixProblemsFirst}
              </span>
            ),
          }
        : savedShareOnly
          ? {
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
      includesPlacement="inline"
      stagedAccess
      extraOptions={
        state === null ? null : (
          <BotShareContents
            document={state.document}
            excluded={state.excluded}
            problems={problems}
            {...(fix === undefined ? {} : { fix })}
          />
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
