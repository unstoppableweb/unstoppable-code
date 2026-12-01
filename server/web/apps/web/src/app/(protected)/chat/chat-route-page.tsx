import { isCloudWorktreeCombineEnabled } from '@/lib/cloud/cloud-worktree-combine-policy';
import type { Viewport } from 'next';
import type { CuratedBlueprintCatalogItem } from '@canopy/protocol';
import { FirstScreenChatPage } from '@/components/chat/first-screen-chat-page';
import { loadChatFirstScreen } from '@/lib/first-screen/chat-first-screen.server';
import {
  firstScreenSource,
  firstScreenWanted,
  type FirstScreenLoad,
} from '@/lib/first-screen/first-screen-read.server';
import { getCloudDebugClientInfo } from '@/lib/cloud/cloud-debug-client-info';
import { isRemoteControlAvailable } from '@/lib/feature-flags/remote-control-availability';
import { isWebCoreClientEnabledForBrowserUser } from '@/lib/feature-flags/web-core-client';
import { isAgentSecretRequestsEnabledFor } from '@/lib/feature-flags/agent-secret-requests';
import { isSharedArtifactsEnabledFor } from '@/lib/feature-flags/shared-artifacts';
import { WebSharedArtifactsHostProvider } from '@/components/settings-host/WebSharedArtifactsHostProvider';
import { isCloudDurableTerminalsEnabledFor } from '@/lib/feature-flags/cloud-durable-terminals';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { isCloudWorktreeCreationReady } from '@/lib/cloud/cloud-worktree-creation-policy';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { getAccountAppearance } from '@/lib/account/appearance-service';
import { resolveConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { DEFAULT_CHAT_DETAIL } from '@canopy/protocol/chat-detail';
import { resolveBillingChrome } from '@/lib/billing/billing-chrome';
import {
  NEW_TASK_HEADINGS,
  pickNewTaskHeading,
} from '@/components/remote-control/newTaskHeadings';
import {
  coworkSuggestedPromptsFromHandoff,
  pickCoworkSuggestedPrompts,
  type SuggestedPrompt,
} from '@/components/remote-control/suggestedPrompts';
import { layoutTierForUserAgent } from '@/lib/mobile-user-agent';
import { getFreshSessionUser } from '@/lib/account/auth-gate-service';
import type { ChatRouteSharedChat } from '@/lib/chat-route';
import {
  HEADING_HANDOFF_PARAM,
  SEND_HANDOFF_PARAM,
  SUGGESTED_PROMPTS_HANDOFF_PARAM,
} from '@/components/chat/heading-handoff-param';
import { listPublicShareDirectory } from '@/lib/public-share-directory';
import type { auth } from '@/lib/auth';
import type { JSX } from 'react';

/**
 * The signed-in chat surface shared by `/chat` (New Task) and
 * `/chat/<chatId>` (one cloud chat, REG-3030). Both routes render the same
 * `ChatPage`; the chat route only adds the chat it was opened for. Not a route
 * file: Next only routes `page.tsx`.
 */

export type ChatSession = NonNullable<
  Awaited<ReturnType<typeof auth.api.getSession>>
>;

export type ChatRouteSearchParams = Record<
  string,
  string | string[] | undefined
>;

interface NewTaskHeadingSelection {
  readonly heading: string;
  readonly index: number;
  readonly handoff: boolean;
}

interface NewTaskHandoffSelection {
  readonly heading: NewTaskHeadingSelection;
  readonly send: boolean;
  /**
   * The suggested-prompt rows for this render: the handed-over set when it is
   * valid, else a fresh server pick.
   */
  readonly suggestedPrompts: readonly SuggestedPrompt[];
}

function selectNewTaskHeading(
  headingParam: string | string[] | undefined,
): NewTaskHeadingSelection {
  if (typeof headingParam === 'string' && /^\d+$/.test(headingParam)) {
    const index = Number(headingParam);
    if (Number.isSafeInteger(index) && index < NEW_TASK_HEADINGS.length) {
      return { heading: NEW_TASK_HEADINGS[index], index, handoff: true };
    }
  }

  const heading = pickNewTaskHeading();
  const index = NEW_TASK_HEADINGS.indexOf(heading);
  return {
    heading,
    // `pickNewTaskHeading` is contractually sourced from this array. Retain a
    // defensive fallback so a future implementation change cannot emit an
    // invalid handoff index.
    index: index >= 0 ? index : 0,
    handoff: false,
  };
}

export async function selectRequestNewTaskHandoff(
  searchParams: Promise<ChatRouteSearchParams> | undefined,
): Promise<NewTaskHandoffSelection> {
  const resolved = searchParams === undefined ? {} : await searchParams;
  return {
    heading: selectNewTaskHeading(resolved[HEADING_HANDOFF_PARAM]),
    send: resolved[SEND_HANDOFF_PARAM] === '1',
    // Honored on any request, exactly like the heading above: it can only
    // choose which pool rows render, so there is nothing to gate. Only the send
    // marker's composer-first hold is guest-gated (`newTaskHandoff`), because
    // it changes behavior; its outstanding-send latch is not.
    suggestedPrompts:
      coworkSuggestedPromptsFromHandoff(
        resolved[SUGGESTED_PROMPTS_HANDOFF_PARAM],
      ) ?? pickCoworkSuggestedPrompts(),
  };
}

async function loadCuratedBlueprints(): Promise<
  readonly CuratedBlueprintCatalogItem[]
> {
  try {
    const page = await listPublicShareDirectory({
      includeAgents: false,
      curatedBlueprintsOnly: true,
      kind: 'blueprint',
    });
    return page.items.flatMap((item) =>
      item.kind === 'blueprint' &&
      item.curated === true &&
      item.externalId &&
      item.contentHash
        ? [
            {
              externalId: item.externalId,
              contentHash: item.contentHash,
              name: item.name,
              description: item.description,
              ...(item.color === undefined ? {} : { color: item.color }),
            },
          ]
        : [],
    );
  } catch {
    // The modal retains its plain create path when the public catalog cannot
    // be read. A catalog outage must not make the chat route unavailable.
    return [];
  }
}

/**
 * Chat-scoped viewport (CAN-1206, inherited from `/portal`). `viewportFit:
 * 'cover'` lets the mobile shell's `env(safe-area-inset-*)` padding actually
 * take effect on notch / home-indicator devices, and `interactiveWidget:
 * 'resizes-content'` makes the on-screen keyboard shrink the (dvh-sized)
 * layout so the sticky chat composer stays visible above it instead of being
 * covered. Scoped to this route so the marketing/landing pages keep the
 * app-wide default viewport.
 */
export const CHAT_VIEWPORT: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
};

export interface SignedInChatPageOptions {
  readonly requestHeaders: Headers;
  readonly session: ChatSession;
  readonly searchParams: Promise<ChatRouteSearchParams> | undefined;
  readonly cloudAgentsEnabled: boolean;
  /**
   * The cloud chat `/chat/<chatId>` was opened for, already resolved as one
   * the signed-in user may open. Absent on `/chat`.
   */
  readonly routeChatId?: string;
  /**
   * When `routeChatId` is a chat shared with the user, the share as their
   * own listing reports it, so the page lists the chat without depending on
   * its shared-chat discovery.
   */
  readonly routeSharedChat?: ChatRouteSharedChat;
  /**
   * The DB-backed account row, when the caller already read it (the chat
   * route needs it to resolve access). Read here otherwise.
   */
  readonly accountUser?: FreshSessionUser;
}

type FreshSessionUser = Awaited<ReturnType<typeof getFreshSessionUser>>;

export async function renderSignedInChatPage({
  requestHeaders,
  session,
  searchParams,
  cloudAgentsEnabled,
  routeChatId,
  routeSharedChat,
  accountUser: resolvedAccountUser,
}: SignedInChatPageOptions): Promise<JSX.Element> {
  // Every flag is resolved server-side and threaded down so the browser never
  // evaluates LaunchDarkly: the CanopyClient (CAN-742) picks the SSE vs.
  // long-poll transport, and the sidebar only exposes the flag-gated
  // worktree-archive action when enabled (workspace removal is NOT gated by
  // that flag). `canopy-cloud-agents`, resolved by the route, decides whether the
  // Cloud section and its `/api/cloud` bootstrap exist at all.
  // Cloud Git (REG-3021) is on only where the answer can matter: a signed-in,
  // non-guest user on the cloud surface of a deployment with encrypted token
  // storage. Everyone else gets `false`, which is also the client default.
  //
  // `/chat` is CHROMELESS — no `TopNav` — so the account control lives in the
  // chat sidebar instead. Teams and billing are resolved HERE rather than
  // inherited from the layout, because a layout cannot pass props into its
  // children. Guests are excluded from both for the same reason the layout
  // excludes them: they have no billing account and no orgs, so both answers
  // are already known and resolving them would light up chrome they cannot use.
  const guest = session.user.isAnonymous === true;
  // `resolveBillingChrome` needs the DB-backed account row (numeric id +
  // externalId), which the better-auth session user does not carry. Skipped
  // outright for a guest, who has no billing account to resolve.
  const accountUser = guest
    ? null
    : resolvedAccountUser !== undefined
      ? resolvedAccountUser
      : await getFreshSessionUser(requestHeaders);
  // Started before the page's own reads and not awaited here: the surface
  // renders without it and takes it as it streams in.
  const firstScreen: FirstScreenLoad | null =
    accountUser === null || !cloudAgentsEnabled || !(await firstScreenWanted())
      ? null
      : loadChatFirstScreen(routeChatId ?? null);
  const [
    billing,
    chatDetail,
    remoteControlRoutes,
    webCoreClientEnabled,
    durableTerminalsFlag,
    agentSecretRequestsEnabled,
    connectProviders,
    providerKeysEnabled,
    sharedArtifactsEnabled,
  ] = await Promise.all([
    accountUser === null
      ? Promise.resolve(null)
      : resolveBillingChrome(accountUser),
    // The account's chat detail from Appearance; a guest gets the default.
    accountUser === null
      ? Promise.resolve(DEFAULT_CHAT_DETAIL)
      : getAccountAppearance(accountUser).then(
          (appearance) => appearance.chatDetail,
        ),
    // Whether this account reaches a paired computer: direct over the device
    // relay only (CAN-5986). A guest has no paired computer.
    accountUser === null
      ? Promise.resolve({ direct: false })
      : Promise.resolve({ direct: isRemoteControlAvailable() }),
    // The browser's web core connection (CAN-6091): signed-in users only.
    accountUser === null
      ? Promise.resolve(false)
      : isWebCoreClientEnabledForBrowserUser(session.user),
    // Cloud terminals on the web core (CAN-6094): signed-in users only.
    accountUser === null
      ? Promise.resolve(false)
      : isCloudDurableTerminalsEnabledFor(session.user),
    // Agent secret requests (agent-secret-requests U5): signed-in users only.
    accountUser === null
      ? Promise.resolve(false)
      : isAgentSecretRequestsEnabledFor(accountUser),
    // The first-visit card, only on New Task: a chat route already has one.
    accountUser === null || routeChatId !== undefined
      ? Promise.resolve(null)
      : resolveConnectProvidersOnboarding(accountUser, { cloudAgentsEnabled }),
    accountUser === null || !cloudAgentsEnabled
      ? Promise.resolve(false)
      : isCloudProviderKeysEnabled(accountUser),
    // Shared artifacts (CAN-8018): signed-in users only. On, the page mounts
    // a view-only host port, so a chat visual's and the file viewer's Share
    // control render disabled here: creation is desktop-only.
    accountUser === null
      ? Promise.resolve(false)
      : isSharedArtifactsEnabledFor(accountUser),
  ]);
  // Only over the connection, and attach items reach it only on the push
  // stream, as the web core offers `worker.terminal.attach`.
  const cloudDurableTerminalsEnabled =
    webCoreClientEnabled && durableTerminalsFlag && isRealtimeStreamEnabled();
  const cloudGitEnabled = cloudAgentsEnabled && !guest && isCloudGitEnabled();
  // The deployment readiness switch for new worktrees (REG-3022) reaches the
  // browser only as this boolean, resolved from the server's environment for
  // the same signed-in, non-guest cloud user as Cloud Git above. The client
  // combines the two.
  const worktreeCreationAvailable =
    cloudAgentsEnabled && !guest && isCloudWorktreeCreationReady();
  // The same for NEW Add repository combines (Task 6); saved ones never ask.
  const worktreeCombineAvailable =
    cloudAgentsEnabled && !guest && isCloudWorktreeCombineEnabled();
  const handoff = await selectRequestNewTaskHandoff(searchParams);
  const handoffSend = handoff.send || handoff.heading.handoff;
  const curatedBlueprints = cloudAgentsEnabled
    ? await loadCuratedBlueprints()
    : [];

  const page = (
    <FirstScreenChatPage
      firstScreen={firstScreenSource(firstScreen)}
      debugClientInfo={getCloudDebugClientInfo()}
      cloudAgentsEnabled={cloudAgentsEnabled}
      cloudGitEnabled={cloudGitEnabled}
      webCoreClientEnabled={webCoreClientEnabled}
      agentSecretRequestsEnabled={agentSecretRequestsEnabled}
      cloudDurableTerminalsEnabled={cloudDurableTerminalsEnabled}
      chatDetail={chatDetail}
      worktreeCreationAvailable={worktreeCreationAvailable}
      worktreeCombineAvailable={worktreeCombineAvailable}
      guest={guest}
      billing={billing}
      connectProviders={connectProviders}
      providerKeysEnabled={providerKeysEnabled}
      viewerUserId={accountUser?.externalId}
      remoteControlRoutes={remoteControlRoutes}
      account={{
        name: session.user.name,
        email: session.user.email,
        image: session.user.image ?? null,
        role: session.user.role,
        status: session.user.status,
        accountKey: session.user.id,
        ...(session.session?.id === undefined
          ? {}
          : { authGeneration: session.session.id }),
      }}
      // Seeds the responsive tier for the FIRST PAINT only, so a phone does
      // not hydrate the desktop shell and then snap to the mobile one. The
      // client's `matchMedia` subscription takes over and wins any
      // disagreement.
      layoutTier={layoutTierForUserAgent(requestHeaders.get('user-agent'))}
      // Server-picked for the same reason `newTaskHeading` below is, and
      // preserved across the guest send the same way. See
      // `portal/suggestedPrompts`.
      suggestedPrompts={handoff.suggestedPrompts}
      curatedBlueprints={curatedBlueprints}
      // Picked here, on the server, so the value the browser hydrates against
      // is the one it was sent. This route already renders dynamically (it
      // reads headers and the session). A valid handoff index preserves the
      // pre-session heading; every other request re-rolls on page load.
      newTaskHeading={handoff.heading.heading}
      // Only a newly authenticated guest with an explicit send marker (or the
      // legacy validated heading token during the backend-first rollout) keeps
      // the composer-first surface mounted across the handoff. A signed-in
      // user who manually supplies the same query parameter retains the
      // returning-user hydration guard.
      newTaskHandoff={guest && handoffSend}
      // Any session can be crossing a send handoff: since CAN-4769 a
      // signed-out send signs in to a real account first. This seeds the
      // outstanding-send latch, which the New Task view clears when no draft
      // is stored, and is what lets it resume a saved send, so only the
      // explicit `hs=1` marker counts (a guest's legacy heading token still
      // holds the composer-first surface above).
      newTaskHandoffSend={handoff.send}
      {...(routeChatId === undefined ? {} : { routeChatId })}
      {...(routeSharedChat === undefined ? {} : { routeSharedChat })}
    />
  );
  return sharedArtifactsEnabled ? (
    <WebSharedArtifactsHostProvider>{page}</WebSharedArtifactsHostProvider>
  ) : (
    page
  );
}
