import {
  installRepositoryPort,
  type RepositoryPort,
} from '@canopy/core-runtime/node/chat/host/repository';
import * as labsChoice from '@canopy/core-platform/local-sandbox/labs-choice';
import * as sandboxSettings from '@canopy/core-platform/local-sandbox/settings';
import { LocalSandboxStateError } from '@canopy/core-platform/local-sandbox/store';
import * as pluginSelections from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { inferLegacyExecutionHarness } from '@canopy/desktop-shared/types';
import * as ruleRevisions from '../../approvals/rule-revisions';
import * as botEntryGuard from '../../bots/bot-entry-guard';
import * as primaryChat from '../../bots/primary-chat';
import * as desktopSandboxStore from '../desktop-local-sandbox-store';
import type * as usageLimitedChats from '../usage-limited-chats-registry';

// Each function member looks the desktop export up on every call, so old-path
// jest.mock and jest.spyOn keep working after a consumer moves. The error
// class is the host's own, so `new` and `instanceof` share one identity.
export const repositoryPort: RepositoryPort = {
  readDesktopLocalSandboxEnabled: (...args) =>
    labsChoice.readDesktopLocalSandboxEnabled(...args),
  resolveLocalSandboxDisposition: (...args) =>
    sandboxSettings.resolveLocalSandboxDisposition(...args),
  createDesktopLocalSandboxStore: (...args) =>
    desktopSandboxStore.createDesktopLocalSandboxStore(...args),
  LocalSandboxStateError,
  markChatApprovalStateChanged: (...args) =>
    ruleRevisions.markChatApprovalStateChanged(...args),
  guardBotStorage: (...args) => botEntryGuard.guardBotStorage(...args),
  isTombstonedBotPrimaryScope: (...args) =>
    primaryChat.isTombstonedBotPrimaryScope(...args),
  isRegistryPrimaryChat: (...args) =>
    primaryChat.isRegistryPrimaryChat(...args),
  // Loaded on demand, as the legacy migration loaded it: only a turn that
  // otherwise completed reads the registry, so the repository's graph stays
  // free of it until then.
  hasShutdownRecordForTurn: async (...args) =>
    (await import('../usage-limited-chats-registry')).hasShutdownRecordForTurn(
      ...args,
    ),
  normalizeLegacyPluginSelections: (...args) =>
    pluginSelections.normalizePluginSelections(...args),
  inferLegacyExecutionHarness: (...args) =>
    inferLegacyExecutionHarness(...args),
};

installRepositoryPort(repositoryPort);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Port<Member extends keyof RepositoryPort> = RepositoryPort[Member];
type HostBindOwner = ReturnType<
  typeof desktopSandboxStore.createDesktopLocalSandboxStore
>['trusted']['bindOwner'];
type PortBindOwner = ReturnType<
  Port<'createDesktopLocalSandboxStore'>
>['trusted']['bindOwner'];

// The port's structural types must stay equal to the host originals.
export type RepositoryPortTypesMatchTheHost = [
  Same<
    Port<'readDesktopLocalSandboxEnabled'>,
    typeof labsChoice.readDesktopLocalSandboxEnabled
  >,
  Same<
    Parameters<Port<'createDesktopLocalSandboxStore'>>,
    Parameters<typeof desktopSandboxStore.createDesktopLocalSandboxStore>
  >,
  Same<
    InstanceType<Port<'LocalSandboxStateError'>>['code'],
    InstanceType<typeof LocalSandboxStateError>['code']
  >,
  Same<
    Parameters<Port<'resolveLocalSandboxDisposition'>>,
    Parameters<typeof sandboxSettings.resolveLocalSandboxDisposition>
  >,
  Same<
    ReturnType<Port<'resolveLocalSandboxDisposition'>>,
    ReturnType<typeof sandboxSettings.resolveLocalSandboxDisposition>
  >,
  Same<
    ConstructorParameters<Port<'LocalSandboxStateError'>>,
    ConstructorParameters<typeof LocalSandboxStateError>
  >,
  Same<Parameters<PortBindOwner>, Parameters<HostBindOwner>>,
  Same<ReturnType<PortBindOwner>, ReturnType<HostBindOwner>>,
  Same<
    Port<'markChatApprovalStateChanged'>,
    typeof ruleRevisions.markChatApprovalStateChanged
  >,
  Same<Port<'guardBotStorage'>, typeof botEntryGuard.guardBotStorage>,
  Same<
    Port<'isTombstonedBotPrimaryScope'>,
    typeof primaryChat.isTombstonedBotPrimaryScope
  >,
  Same<Port<'isRegistryPrimaryChat'>, typeof primaryChat.isRegistryPrimaryChat>,
  Same<
    Port<'hasShutdownRecordForTurn'>,
    typeof usageLimitedChats.hasShutdownRecordForTurn
  >,
  Same<
    Port<'normalizeLegacyPluginSelections'>,
    typeof pluginSelections.normalizePluginSelections
  >,
  Same<
    Parameters<Port<'inferLegacyExecutionHarness'>>,
    Parameters<typeof inferLegacyExecutionHarness>
  >,
  Same<
    ReturnType<Port<'inferLegacyExecutionHarness'>>,
    ReturnType<typeof inferLegacyExecutionHarness>
  >,
] extends true[]
  ? true
  : never;
export const repositoryPortTypesMatchTheHost: RepositoryPortTypesMatchTheHost = true;
