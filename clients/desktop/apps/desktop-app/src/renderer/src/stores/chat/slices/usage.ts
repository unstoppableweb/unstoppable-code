import { ownsLocalSend } from '../local-send-owner';
import { resolveSendIdentity } from '@/stores/workspaceContextStore';
import { getWorktreeChatContext, updateCapturedChatTab } from '../context';
import { isScopeRevisionedLive, waitForChatScopeLive } from './revisioned';
import { CHAT_BILLING_FAILED_TITLE } from '../revisioned-copy';
import type { ChatTabSettingsPatch } from '@canopy/desktop-shared/types';
import { type ChatTab } from '../types';
import type { StateCreator } from 'zustand';
import type { ChatState, ChatUsageSlice } from '../state';

const pendingBillingChoices = new Map<string, symbol>();

export const createUsageSlice: StateCreator<
  ChatState,
  [],
  [],
  ChatUsageSlice
> = (set, get) => ({
  dismissLlmProviderUsageLimitBanner: (dismissKey, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => ({
        ...t,
        dismissedLlmProviderUsageLimitBannerKey: dismissKey,
      })),
    );
  },

  routeCreditsContinuation: async (owner, target, scope, resetsAt) => {
    const stamp = await resolveSendIdentity(owner);
    if (stamp === null || !ownsLocalSend(owner)) return undefined;
    const context = getWorktreeChatContext(get(), target);
    if (
      !context?.activeTab ||
      context.activeTab.kind === 'file' ||
      context.chatId !== target.chatId
    )
      return undefined;
    const activatedAt = Date.now();
    const result = await get().dispatchChatCommand(
      context.selection,
      {
        type: 'chat.patch_tab_settings',
        tabId: target.chatId,
        patch: {
          billingExplicitlyChosen: true,
          aiCreditsRouting: {
            active: true,
            scope,
            activatedAt,
            ...(resetsAt !== undefined && { resetsAt }),
          },
          subscriptionBillingOverride: false,
        },
      },
      {
        localAccountEpoch: owner,
        failureNotice: { title: CHAT_BILLING_FAILED_TITLE, scope: 'chat' },
      },
    );
    if (result !== 'accepted' || !ownsLocalSend(owner)) return undefined;
    const routed = get().enableAiCreditsRouting(
      { scope, resetsAt, committedAt: activatedAt },
      target,
    );
    if (routed !== undefined && scope === 'persistent')
      get().rememberBillingFramework('ai-credits', stamp);
    return routed;
  },

  enableAiCreditsRouting: (input, target): number | undefined => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return undefined;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return undefined;
    const activatedAt = input.committedAt ?? Date.now();
    const aiCreditsRouting = {
      active: true as const,
      scope: input.scope,
      activatedAt,
      ...(input.resetsAt !== undefined ? { resetsAt: input.resetsAt } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    };
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next: ChatTab = {
          ...t,
          billingExplicitlyChosen: true,
          aiCreditsRouting,
        };
        delete next.subscriptionBillingOverride;
        if (t.llmProviderUsageLimitBanner) {
          next.dismissedLlmProviderUsageLimitBannerKey =
            t.llmProviderUsageLimitBanner.dismissKey;
        }
        return next;
      }),
    );
    if (
      input.committedAt === undefined &&
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      void get().dispatchChatCommand(
        context.selection,
        {
          type: 'chat.patch_tab_settings',
          tabId: context.chatId,
          patch: {
            billingExplicitlyChosen: true,
            aiCreditsRouting,
            subscriptionBillingOverride: false,
          },
        },
        { failureNotice: { title: CHAT_BILLING_FAILED_TITLE, scope: 'chat' } },
      );
    }
    return activatedAt;
  },

  clearAiCreditsRouting: (target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        if (!t.aiCreditsRouting) return t;
        const next = { ...t };
        delete next.aiCreditsRouting;
        return next;
      }),
    );
    if (
      activeTab.aiCreditsRouting &&
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      void get().dispatchChatCommand(context.selection, {
        type: 'chat.patch_tab_settings',
        tabId: context.chatId,
        patch: { aiCreditsRouting: null },
      });
    }
  },

  setAiCreditsRoutingResetsAt: (input, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    const routing = activeTab.aiCreditsRouting;
    if (
      !routing?.active ||
      routing.scope !== 'session' ||
      routing.activatedAt !== input.activatedAt
    ) {
      return;
    }
    const aiCreditsRouting = { ...routing, resetsAt: input.resetsAt };
    set((state) =>
      updateCapturedChatTab(state, context, (t) =>
        t.aiCreditsRouting?.activatedAt === input.activatedAt
          ? { ...t, aiCreditsRouting }
          : t,
      ),
    );
    if (
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      void get().dispatchChatCommand(context.selection, {
        type: 'chat.patch_tab_settings',
        tabId: context.chatId,
        patch: { aiCreditsRouting },
      });
    }
  },

  selectBillingFramework: (framework, target): void => {
    const context = getWorktreeChatContext(get(), target);
    if (!context) return;
    const { activeTab } = context;
    if (!activeTab || activeTab.kind === 'file') return;
    const choiceKey = `${context.selection.projectId}/${context.selection.worktreeId}/${context.chatId}`;
    const choiceToken = Symbol();
    pendingBillingChoices.set(choiceKey, choiceToken);
    const rollbackSubscription = (): void => {
      if (pendingBillingChoices.get(choiceKey) !== choiceToken) return;
      pendingBillingChoices.delete(choiceKey);
      set((state) =>
        updateCapturedChatTab(state, context, (tab) => {
          if (tab.aiCreditsRouting || tab.subscriptionBillingOverride !== true)
            return tab;
          const next = { ...tab };
          if (activeTab.aiCreditsRouting)
            next.aiCreditsRouting = activeTab.aiCreditsRouting;
          else delete next.aiCreditsRouting;
          if (activeTab.subscriptionBillingOverride !== undefined)
            next.subscriptionBillingOverride =
              activeTab.subscriptionBillingOverride;
          else delete next.subscriptionBillingOverride;
          if (activeTab.billingExplicitlyChosen !== undefined)
            next.billingExplicitlyChosen = activeTab.billingExplicitlyChosen;
          else delete next.billingExplicitlyChosen;
          return next;
        }),
      );
    };
    const activatedAt = Date.now();
    const canonicalPatch: ChatTabSettingsPatch =
      framework === 'ai-credits'
        ? {
            billingExplicitlyChosen: true,
            aiCreditsRouting: {
              active: true,
              scope: 'persistent',
              activatedAt,
            },
            subscriptionBillingOverride: false,
          }
        : {
            billingExplicitlyChosen: true,
            aiCreditsRouting: null,
            subscriptionBillingOverride: true,
          };
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next: ChatTab = { ...t, billingExplicitlyChosen: true };
        if (framework === 'ai-credits') {
          next.aiCreditsRouting = {
            active: true,
            scope: 'persistent',
            activatedAt,
          };
          delete next.subscriptionBillingOverride;
          if (t.llmProviderUsageLimitBanner) {
            next.dismissedLlmProviderUsageLimitBannerKey =
              t.llmProviderUsageLimitBanner.dismissKey;
          }
        } else {
          delete next.aiCreditsRouting;
          next.subscriptionBillingOverride = true;
        }
        return next;
      }),
    );
    if (
      isScopeRevisionedLive(
        get(),
        context.selection.projectId,
        context.selection.worktreeId,
      )
    ) {
      void get()
        .dispatchChatCommand(
          context.selection,
          {
            type: 'chat.patch_tab_settings',
            tabId: context.chatId,
            patch: canonicalPatch,
          },
          {
            ...(framework === 'subscription'
              ? { rollback: rollbackSubscription }
              : {}),
            failureNotice: { title: CHAT_BILLING_FAILED_TITLE, scope: 'chat' },
          },
        )
        .then((disposition) => {
          if (disposition !== 'accepted' && framework === 'subscription')
            rollbackSubscription();
          if (pendingBillingChoices.get(choiceKey) === choiceToken)
            pendingBillingChoices.delete(choiceKey);
        });
    } else {
      pendingBillingChoices.delete(choiceKey);
    }
    get().rememberBillingFramework(framework);
  },

  rememberBillingFramework: (framework, composerOwner): void => {
    set((state) =>
      state.modelDefaults
        ? {
            modelDefaults: {
              ...state.modelDefaults,
              billingFramework: framework,
            },
          }
        : {},
    );
    void window.api
      .savePreferences({
        lastChatBillingFramework: framework,
        ...(composerOwner !== undefined && { composerOwner }),
      })
      .catch(() => {});
  },

  setSharedRun: async (
    projectId,
    worktreeId,
    chatId,
    sharedRun,
  ): Promise<void> => {
    const context = getWorktreeChatContext(get(), {
      projectId,
      worktreeId,
      chatId,
    });
    if (!context) return;
    if (context.activeTab?.kind === 'file') return;
    const previousSharedRun = context.activeTab?.sharedRun;
    set((state) =>
      updateCapturedChatTab(state, context, (t) => {
        const next = { ...t };
        if (sharedRun) {
          next.sharedRun = sharedRun;
        } else {
          delete next.sharedRun;
        }
        return next;
      }),
    );
    if (isScopeRevisionedLive(get(), projectId, worktreeId)) {
      let disposition = await get().dispatchChatCommand(
        context.selection,
        {
          type: 'chat.patch_tab_settings',
          tabId: chatId,
          patch: { sharedRun: sharedRun ?? null },
        },
        { callerReportsFailure: true },
      );
      if (
        (disposition === 'transport_failed' || disposition === 'conflict') &&
        (await waitForChatScopeLive(projectId, worktreeId))
      ) {
        disposition = await get().dispatchChatCommand(
          context.selection,
          {
            type: 'chat.patch_tab_settings',
            tabId: chatId,
            patch: { sharedRun: sharedRun ?? null },
          },
          { callerReportsFailure: true },
        );
      }
      if (disposition === 'accepted') {
        get().dismissChatStateNotice(
          projectId,
          worktreeId,
          chatId,
          'command_succeeded',
        );
      }
      if (disposition !== 'accepted') {
        const same = sharedRun?.externalId === previousSharedRun?.externalId;
        const kept = same ? sharedRun : previousSharedRun;
        set((state) =>
          updateCapturedChatTab(state, context, (tab) => {
            const next = { ...tab };
            if (kept) next.sharedRun = kept;
            else delete next.sharedRun;
            return next;
          }),
        );
        throw new Error('Failed to persist shared-run metadata');
      }
    }
  },
});
