import type { DeepLinkResolveShareResponse } from '@canopy/protocol/share-deep-link';
import type { DesktopShareDeepLinkEntity } from '@canopy/protocol/share-deep-link';
import {
  WORKSPACE_TEMPLATE_SHARE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
} from '@canopy/protocol/workspace-templates';
import {
  SCHEDULED_WORKFLOW_ITEM_LABEL,
  WORKFLOW_ITEM_LABEL,
} from '@canopy/ui-shared/lib/workflow-labels';
import { MODEL_PRESET_LABEL } from '@canopy/ui-shared/lib/model-preset-labels';
import { CONTEXT_MISMATCH_REFUSAL_SENTENCE } from './share-refusal-copy';

export type ShareInstallEntity = Exclude<
  DesktopShareDeepLinkEntity,
  'shared-container'
>;

export type ShareInstallActionState =
  | 'install'
  | 'installing'
  | 'update'
  | 'updating'
  | 'open'
  | 'use-in-chat';

const ENTITY_NOUN: Readonly<Record<ShareInstallEntity, string>> = {
  skill: 'skill',
  plugin: 'plugin',
  pipeline: WORKFLOW_ITEM_LABEL.toLowerCase(),
  automation: SCHEDULED_WORKFLOW_ITEM_LABEL.toLowerCase(),
  agent: MODEL_PRESET_LABEL.toLowerCase(),
  bot: 'Bot',
  collection: 'collection',
  workspace: 'project',
};

export function isShareInstallEntity(
  entity: DesktopShareDeepLinkEntity,
): entity is ShareInstallEntity {
  return Object.prototype.hasOwnProperty.call(ENTITY_NOUN, entity);
}

const DEFAULT_DESCRIPTION: Readonly<Record<ShareInstallEntity, string>> = {
  skill: 'A skill your agents can use when it fits the task.',
  plugin: 'A plugin that adds tools and skills to your agents.',
  pipeline: 'A workflow you can run on a project when you need it.',
  automation: 'A workflow that runs a task for you on a schedule.',
  agent: 'A model preset you can select in chat.',
  bot: 'A Bot you can add as your own copy.',
  collection: 'A set of skills and plugins that install together.',
  workspace: 'A project template with its setup ready to use.',
};

export function shareInstallActionLabel(
  entity: ShareInstallEntity,
  state: ShareInstallActionState,
): string {
  switch (state) {
    case 'install':
      return 'Install';
    case 'installing':
      return 'Installing…';
    case 'update':
      return 'Update';
    case 'updating':
      return 'Updating…';
    case 'open':
      return `Open ${ENTITY_NOUN[entity]}`;
    case 'use-in-chat':
      return 'Use in this chat';
  }
}

export function shareInstallEntityNoun(entity: ShareInstallEntity): string {
  return ENTITY_NOUN[entity];
}

export function shareInstallTypeLabel(entity: ShareInstallEntity): string {
  if (entity === 'workspace') return WORKSPACE_TEMPLATE_SHARE_LABEL;
  const noun = ENTITY_NOUN[entity];
  return `${noun.charAt(0).toUpperCase()}${noun.slice(1)}`;
}

export function shareInstallPlaceholderTitle(
  entity: ShareInstallEntity,
): string {
  return `Shared ${
    entity === 'workspace'
      ? WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER
      : ENTITY_NOUN[entity]
  }`;
}

export function shareInstallDefaultDescription(
  entity: ShareInstallEntity,
): string {
  return DEFAULT_DESCRIPTION[entity];
}

export type ShareAttributionPart =
  | { readonly kind: 'sharer'; readonly name: string }
  | { readonly kind: 'owner'; readonly name: string }
  | {
      readonly kind: 'audience';
      readonly label: string;
      readonly name?: string;
    };

export const SHARE_ATTRIBUTION_SEPARATOR = ' · ';

export const SHARE_ATTRIBUTION_SHARER_PREFIX = 'Shared by ';

export function shareAttributionParts({
  sharerName,
  ownerName,
  audienceLabel,
  audienceName,
  preserveOwnerWhitespace = false,
}: {
  readonly sharerName?: string | null;
  readonly ownerName?: string | null;
  readonly audienceLabel?: string | null;
  readonly audienceName?: string | null;
  readonly preserveOwnerWhitespace?: boolean;
}): readonly ShareAttributionPart[] {
  const parts: ShareAttributionPart[] = [];
  const sharer = sharerName?.trim();
  if (sharer) parts.push({ kind: 'sharer', name: sharer });
  const owner = preserveOwnerWhitespace ? ownerName : ownerName?.trim();
  if (owner) parts.push({ kind: 'owner', name: owner });
  const audience = audienceLabel?.trim();
  const name = audienceName?.trim();
  if (audience) {
    parts.push({
      kind: 'audience',
      label: audience,
      ...(name ? { name } : {}),
    });
  }
  return parts;
}

function shareAttributionPartText(part: ShareAttributionPart): string {
  switch (part.kind) {
    case 'sharer':
      return `${SHARE_ATTRIBUTION_SHARER_PREFIX}${part.name}`;
    case 'owner':
      return part.name;
    case 'audience':
      return part.name ? `${part.label}: ${part.name}` : part.label;
  }
}

export function shareAttributionText(
  parts: readonly ShareAttributionPart[],
): string {
  return parts.map(shareAttributionPartText).join(SHARE_ATTRIBUTION_SEPARATOR);
}

export type SkillInstallScope =
  | { readonly kind: 'all-contexts' }
  | { readonly kind: 'organization'; readonly name: string | null }
  | { readonly kind: 'personal' }
  | { readonly kind: 'unknown' };

const SKILL_INSTALL_UPDATE_NOTE =
  "Later edits to the shared skill won't automatically update this copy.";

export function shareInstallSkillEffect(scope: SkillInstallScope): string {
  return joinShareInstallCopyParts(shareInstallSkillEffectParts(scope));
}

export interface ShareInstallCopyPart {
  readonly kind: 'copy' | 'name';
  readonly text: string;
}

function joinShareInstallCopyParts(
  parts: readonly ShareInstallCopyPart[],
): string {
  return parts.map((part) => part.text).join('');
}

export function shareInstallSkillEffectParts(
  scope: SkillInstallScope,
): readonly ShareInstallCopyPart[] {
  switch (scope.kind) {
    case 'all-contexts':
      return [
        {
          kind: 'copy',
          text: `Adds a copy to this device, available in every context. ${SKILL_INSTALL_UPDATE_NOTE}`,
        },
      ];
    case 'personal':
      return [
        {
          kind: 'copy',
          text: `Adds a copy to this device for your Personal context. ${SKILL_INSTALL_UPDATE_NOTE}`,
        },
      ];
    case 'organization': {
      const name = scope.name?.trim();
      return name
        ? [
            { kind: 'copy', text: 'Adds a copy to this device for the ' },
            { kind: 'name', text: name },
            { kind: 'copy', text: ` context. ${SKILL_INSTALL_UPDATE_NOTE}` },
          ]
        : [
            {
              kind: 'copy',
              text: `Adds a copy to this device for the owning organization's context. ${SKILL_INSTALL_UPDATE_NOTE}`,
            },
          ];
    }
    case 'unknown':
      return [
        {
          kind: 'copy',
          text: `Adds a copy to this device. ${SKILL_INSTALL_UPDATE_NOTE}`,
        },
      ];
  }
}

export const SHARE_INSTALL_CHAT_TITLE_MAX_LENGTH = 30;

export function truncateShareInstallChatTitle(title: string): string {
  const points = Array.from(title.trim());
  if (points.length <= SHARE_INSTALL_CHAT_TITLE_MAX_LENGTH) {
    return points.join('');
  }
  const cut = points.slice(0, SHARE_INSTALL_CHAT_TITLE_MAX_LENGTH - 1).join('');
  return `${cut.trimEnd()}…`;
}

export function shareInstallTurnOnInChatLabelParts(
  chatTitle: string,
): readonly ShareInstallCopyPart[] {
  const name = truncateShareInstallChatTitle(chatTitle);
  return name
    ? [
        { kind: 'copy', text: 'Turn on in “' },
        { kind: 'name', text: name },
        { kind: 'copy', text: '”' },
      ]
    : [{ kind: 'copy', text: 'Turn on in this chat' }];
}

export const SHARE_INSTALL_TURNING_ON_LABEL = 'Turning on…';

export type ShareInstallTurnOnInChatFailure = 'stale' | 'busy' | 'failed';

export function shareInstallTurnOnInChatFailureCopy(
  reason: ShareInstallTurnOnInChatFailure,
): string {
  switch (reason) {
    case 'stale':
      return "That chat is no longer open. Turn the plugin on from the chat's plugins.";
    case 'busy':
      return 'Wait for this chat to finish before changing plugins.';
    case 'failed':
      return "Couldn't turn the plugin on in that chat. Turn it on from the chat's plugins.";
  }
}

function isBuiltInMarketplaceOrigin(origin: string): boolean {
  return origin === 'builtin:app' || origin.startsWith('codex-builtin:');
}

const PLUGIN_INSTALL_CONTEXT_NOTE = 'Available in every context.';

function pluginMarketplaceParts(
  marketplaceOrigin: string,
): readonly ShareInstallCopyPart[] {
  return isBuiltInMarketplaceOrigin(marketplaceOrigin)
    ? [{ kind: 'copy', text: 'the built-in marketplace' }]
    : [{ kind: 'name', text: marketplaceOrigin }];
}

export function shareInstallPluginEffectParts(
  marketplaceOrigin: string,
): readonly ShareInstallCopyPart[] {
  if (isBuiltInMarketplaceOrigin(marketplaceOrigin)) {
    return [
      {
        kind: 'copy',
        text: `Installs this plugin from the built-in marketplace. ${PLUGIN_INSTALL_CONTEXT_NOTE}`,
      },
    ];
  }
  return [
    { kind: 'copy', text: 'Adds the ' },
    { kind: 'name', text: marketplaceOrigin },
    {
      kind: 'copy',
      text: ` marketplace to this device if it isn't there yet, then installs this plugin from it. ${PLUGIN_INSTALL_CONTEXT_NOTE}`,
    },
  ];
}

export function shareInstallPluginEffect(marketplaceOrigin: string): string {
  return joinShareInstallCopyParts(
    shareInstallPluginEffectParts(marketplaceOrigin),
  );
}

export function shareInstallPluginInstalledStatusParts(
  marketplaceOrigin: string,
): readonly ShareInstallCopyPart[] {
  return [
    { kind: 'copy', text: 'Installed from ' },
    ...pluginMarketplaceParts(marketplaceOrigin),
    { kind: 'copy', text: '.' },
  ];
}

export function shareInstallPluginInstalledStatus(
  marketplaceOrigin: string,
): string {
  return joinShareInstallCopyParts(
    shareInstallPluginInstalledStatusParts(marketplaceOrigin),
  );
}

export function shareInstallPluginAlreadyAvailableStatusParts(
  marketplaceOrigin: string,
  { installAttempted }: { readonly installAttempted: boolean },
): readonly ShareInstallCopyPart[] {
  return [
    { kind: 'copy', text: 'Already available from ' },
    ...pluginMarketplaceParts(marketplaceOrigin),
    {
      kind: 'copy',
      text: installAttempted ? '. Nothing new was installed.' : '.',
    },
  ];
}

export function shareInstallPluginAlreadyAvailableStatus(
  marketplaceOrigin: string,
  options: { readonly installAttempted: boolean },
): string {
  return joinShareInstallCopyParts(
    shareInstallPluginAlreadyAvailableStatusParts(marketplaceOrigin, options),
  );
}

export type ShareLandingFailureReason = Extract<
  DeepLinkResolveShareResponse,
  { ok: false }
>['reason'];

export interface ShareLandingBrandNames {
  readonly appName: string;
  readonly serverName: string;
}

export function shareUpdateRequiredCopy(brand: ShareLandingBrandNames): string {
  return `Update ${brand.appName} to open this link.`;
}

export const SHARE_UPDATE_REQUIRED_TITLE = 'Shared link';

export function shareLandingErrorCopy(
  reason: ShareLandingFailureReason,
  entity: ShareInstallEntity,
  brand: ShareLandingBrandNames,
  organizationName?: string,
): string {
  const noun = ENTITY_NOUN[entity];
  switch (reason) {
    case 'context-mismatch':
      return organizationName === undefined
        ? CONTEXT_MISMATCH_REFUSAL_SENTENCE
        : `Switch to ${organizationName} to open this share.`;
    case 'not-found':
      return "This share isn't available. It may no longer exist, or you may not have access.";
    case 'sign-in-required':
      return `Log in to open this ${noun}.`;
    case 'not-a-member':
      return `This account doesn't have access to this ${noun}. Try logging in with another account.`;
    case 'client-upgrade-required':
      return `This shared workflow includes dependencies that this version of ${brand.appName} cannot install. Update to the latest version to continue.`;
    case 'share-changed':
      return 'This share changed. Return to the share page to review the updated version.';
    case 'cloud-unreachable':
      return `Couldn't reach ${brand.serverName}. Check your connection and try again.`;
    case 'unsupported-kind':
      return shareUpdateRequiredCopy(brand);
  }
}

export type ShareLandingRecoveryAction =
  | 'sign-in'
  | 'switch-account'
  | 'retry'
  | 'check-for-updates'
  | 'switch-organization';

export function shareLandingRecoveryAction(
  reason: ShareLandingFailureReason,
): ShareLandingRecoveryAction | null {
  switch (reason) {
    case 'sign-in-required':
      return 'sign-in';
    case 'not-a-member':
      return 'switch-account';
    case 'context-mismatch':
      return 'switch-organization';
    case 'cloud-unreachable':
      return 'retry';
    case 'client-upgrade-required':
    case 'unsupported-kind':
      return 'check-for-updates';
    case 'not-found':
    case 'share-changed':
      return null;
  }
}

export function shareLandingRecoveryActionLabel(
  action: ShareLandingRecoveryAction,
): string {
  switch (action) {
    case 'sign-in':
      return 'Log in';
    case 'switch-account':
      return 'Switch account';
    case 'retry':
      return 'Try again';
    case 'check-for-updates':
      return 'Check for updates';
    case 'switch-organization':
      return 'Switch organization';
  }
}

export type ShareInstallProjectDestination =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly name: string | null }
  | { readonly kind: 'unscoped' };

export function shareInstallCopyText(
  parts: readonly ShareInstallCopyPart[],
): string {
  return joinShareInstallCopyParts(parts);
}

function projectDestinationParts(
  destination: Exclude<ShareInstallProjectDestination, { kind: 'unscoped' }>,
): readonly ShareInstallCopyPart[] {
  if (destination.kind === 'personal') {
    return [{ kind: 'copy', text: 'Personal' }];
  }
  const name = destination.name?.trim();
  return name
    ? [{ kind: 'name', text: name }]
    : [{ kind: 'copy', text: 'your organization' }];
}

function projectNameParts(
  projectName: string,
): readonly ShareInstallCopyPart[] {
  const name = projectName.trim();
  return name
    ? [{ kind: 'name', text: name }]
    : [{ kind: 'copy', text: 'Project' }];
}

export function shareInstallProjectEffectParts(
  destination: ShareInstallProjectDestination,
): readonly ShareInstallCopyPart[] | null {
  if (destination.kind === 'unscoped') return null;
  return [
    { kind: 'copy', text: 'Creates your own copy in ' },
    ...projectDestinationParts(destination),
    { kind: 'copy', text: '.' },
  ];
}

export function shareInstallProjectInstalledStatusParts(
  destination: ShareInstallProjectDestination,
): readonly ShareInstallCopyPart[] {
  switch (destination.kind) {
    case 'personal':
      return [{ kind: 'copy', text: 'Added to your Personal projects.' }];
    case 'organization': {
      const name = destination.name?.trim();
      return name
        ? [
            { kind: 'copy', text: 'Added to your projects in ' },
            { kind: 'name', text: name },
            { kind: 'copy', text: '.' },
          ]
        : [
            {
              kind: 'copy',
              text: "Added to your organization's projects.",
            },
          ];
    }
    case 'unscoped':
      return [{ kind: 'copy', text: 'Added to your projects.' }];
  }
}

export function shareInstallProjectInstalledStatus(
  destination: ShareInstallProjectDestination,
): string {
  return joinShareInstallCopyParts(
    shareInstallProjectInstalledStatusParts(destination),
  );
}

export function shareInstallProjectSwitchedParts(
  destination: ShareInstallProjectDestination,
): readonly ShareInstallCopyPart[] {
  if (destination.kind === 'unscoped') return [];
  return [
    { kind: 'copy', text: ' Switched to ' },
    ...projectDestinationParts(destination),
    { kind: 'copy', text: '.' },
  ];
}

export function shareInstallProjectAddedParts(
  projectName: string,
  destination: ShareInstallProjectDestination,
  { switched }: { readonly switched: boolean },
): readonly ShareInstallCopyPart[] {
  if (destination.kind === 'unscoped') {
    return [{ kind: 'copy', text: 'Project added.' }];
  }
  return [
    ...projectNameParts(projectName),
    { kind: 'copy', text: ' was added to ' },
    ...projectDestinationParts(destination),
    { kind: 'copy', text: '.' },
    ...(switched ? shareInstallProjectSwitchedParts(destination) : []),
  ];
}

export function shareInstallProjectOpenFailureParts(
  projectName: string,
  destination: ShareInstallProjectDestination,
  { added, status = '' }: { readonly added: boolean; readonly status?: string },
): readonly ShareInstallCopyPart[] {
  if (status.trim() !== '') {
    return [
      {
        kind: 'copy',
        text: `${status.trim()} The project couldn't be opened.`,
      },
    ];
  }
  if (!added) {
    return projectName.trim()
      ? [
          ...projectNameParts(projectName),
          { kind: 'copy', text: " couldn't be opened." },
        ]
      : [{ kind: 'copy', text: "The project couldn't be opened." }];
  }
  if (destination.kind === 'unscoped') {
    return [
      { kind: 'copy', text: "Project added, but it couldn't be opened." },
    ];
  }
  return [
    ...projectNameParts(projectName),
    { kind: 'copy', text: ' was added to ' },
    ...projectDestinationParts(destination),
    { kind: 'copy', text: ", but it couldn't be opened." },
  ];
}
