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
import { WebSharedArtifactsHostProvider } from '@/components/settings-host/WebSharedArtifactsHostProvider';
import { isRealtimeStreamEnabled } from '@/lib/realtime/route-support';
import { isCloudWorktreeCreationReady } from '@/lib/cloud/cloud-worktree-creation-policy';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { getAccountAppearance } from '@/lib/account/appearance-service';
import { resolveConnectProvidersOnboarding } from '@/lib/account/connect-providers-onboarding';
import { isCloudProviderKeysEnabled } from '@/lib/feature-flags/ai-gateway';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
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
    return [];
  }
}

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
  readonly routeChatId?: string;
  readonly routeSharedChat?: ChatRouteSharedChat;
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
  const accountUser =
    resolvedAccountUser !== undefined
      ? resolvedAccountUser
      : await getFreshSessionUser(requestHeaders);
  const firstScreen: FirstScreenLoad | null =
    accountUser === null || !cloudAgentsEnabled || !(await firstScreenWanted())
      ? null
      : loadChatFirstScreen(routeChatId ?? null);
  const agentSecretRequestsEnabled =
    accountUser !== null && !accountUser.isAnonymous;
  const [
    billing,
    chatDetail,
    remoteControlRoutes,
    connectProviders,
    providerKeysEnabled,
    sharedArtifactsEnabled,
    botTriggersEnabled,
  ] = await Promise.all([
    accountUser === null
      ? Promise.resolve(null)
      : resolveBillingChrome(accountUser),
    accountUser === null
      ? Promise.resolve(DEFAULT_CHAT_DETAIL)
      : getAccountAppearance(accountUser).then(
          (appearance) => appearance.chatDetail,
        ),
    accountUser === null
      ? Promise.resolve({ direct: false })
      : Promise.resolve({ direct: isRemoteControlAvailable() }),
    accountUser === null || routeChatId !== undefined
      ? Promise.resolve(null)
      : resolveConnectProvidersOnboarding(accountUser, { cloudAgentsEnabled }),
    accountUser === null || !cloudAgentsEnabled
      ? Promise.resolve(false)
      : isCloudProviderKeysEnabled(accountUser),
    Promise.resolve(accountUser !== null && !accountUser.isAnonymous),
    accountUser === null
      ? Promise.resolve(false)
      : isBotTriggersEnabledFor(accountUser),
  ]);
  const webCoreClientEnabled =
    accountUser !== null && isRealtimeStreamEnabled();
  const cloudDurableTerminalsEnabled = webCoreClientEnabled;
  const cloudGitEnabled = cloudAgentsEnabled && isCloudGitEnabled();
  const worktreeCreationAvailable =
    cloudAgentsEnabled && isCloudWorktreeCreationReady();
  const worktreeCombineAvailable =
    cloudAgentsEnabled && isCloudWorktreeCombineEnabled();
  const handoff = await selectRequestNewTaskHandoff(searchParams);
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
      billing={billing}
      connectProviders={connectProviders}
      providerKeysEnabled={providerKeysEnabled}
      botTriggersEnabled={botTriggersEnabled}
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
      layoutTier={layoutTierForUserAgent(requestHeaders.get('user-agent'))}
      suggestedPrompts={handoff.suggestedPrompts}
      curatedBlueprints={curatedBlueprints}
      newTaskHeading={handoff.heading.heading}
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
