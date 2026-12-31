import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import { useMarketplaceList } from '@/hooks/useMarketplaceList';
import { pluginNeedsInstall } from '@/lib/pluginInstallStatus';
import { useSafeRemoteImageUrl } from '@/lib/remote-image';
import {
  getUnsupportedReason,
  type PluginSelectorProviderScope,
} from './pluginSelectorScope';
import type { ComposerMenuController } from '@/hooks/useComposerMenu';
import type { ComposerCommand } from '@/lib/composerCommands';
import { useMemo, useState, type JSX } from 'react';
import {
  ComposerMenu,
  type ComposerMenuItem,
  type ComposerMenuIssueTracker,
  type ComposerMenuPlugin,
  type ComposerMenuProps,
} from '@canopy/ui-app';
import { PluginsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { useIssueTrackerAvailability } from '@/hooks/useIssueTrackerAvailability';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import { issueTrackerSettingsLocation } from '@/lib/issueTrackers';

export type ComposerPlusMenuItem = ComposerMenuItem;

export interface ComposerPlusMenuProps extends Omit<
  ComposerMenuProps<ComposerCommand>,
  | 'controller'
  | 'issueTracker'
  | 'plugins'
  | 'onPluginsNeededChange'
  | 'onSelectPlugin'
  | 'isSkillCommand'
  | 'commandKey'
> {
  controller?: ComposerMenuController;
  issueProjectId?: string | null;
  providerScope?: PluginSelectorProviderScope;
  pluginSelections?: ChatTabPluginSelections;
  onSelectPlugin?: (
    ref: ChatTabPluginSelections['pluginRefs'][number],
    meta: { label: string; enabled: boolean },
  ) => void;
}

const isSkillCommand = (command: ComposerCommand): boolean =>
  command.inventoryEntry?.kind.includes('skill') ?? false;

const commandKey = (command: ComposerCommand): string =>
  `${command.name}\u0000${command.inventoryEntry?.id ?? ''}`;

export function ComposerPlusMenu({
  issueProjectId = null,
  ...props
}: ComposerPlusMenuProps): JSX.Element {
  return props.onPickIssue ? (
    <ComposerPlusMenuWithIssueTracker
      {...props}
      issueProjectId={issueProjectId}
    />
  ) : (
    <ComposerPlusMenuContent {...props} issueTracker={null} />
  );
}

function unavailableIssueTrackerDescription(
  { id, label, credentialNoun = 'API key' }: IssueTrackerProviderDescriptor,
  statusPending: boolean,
): string {
  if (statusPending) return `Checking your ${label} connection`;
  const location = issueTrackerSettingsLocation(id);
  const settingsReachableHere =
    typeof document === 'undefined' ||
    document.body.dataset.rendererSurface !== 'app-advisor';
  return settingsReachableHere
    ? `Check your ${label} ${credentialNoun}. Update it in ${location}.`
    : `Check your ${label} ${credentialNoun}. Update it in ${location} in the main window.`;
}

function ComposerPlusMenuWithIssueTracker({
  issueProjectId,
  ...props
}: Omit<ComposerPlusMenuProps, 'issueProjectId'> & {
  issueProjectId: string | null;
}): JSX.Element {
  const availability = useIssueTrackerAvailability(issueProjectId);
  const { needsConnection } = availability;
  if (needsConnection !== null)
    return (
      <ComposerPlusMenuContent
        {...props}
        issueTracker={{
          available: true,
          providers: [needsConnection],
          description: `Connect ${needsConnection.label} to attach its issues`,
        }}
      />
    );
  const listed = availability.providers.filter(
    (entry) => entry.tokenPresent || entry.available,
  );
  const connected = listed.filter((entry) => entry.available);
  const [firstListed] = listed;
  const issueTracker: ComposerMenuIssueTracker | null =
    firstListed === undefined
      ? null
      : {
          available: connected.length > 0,
          providers: (connected.length > 0 ? connected : listed).map(
            (entry) => entry.provider,
          ),
          description:
            connected.length > 0
              ? 'Attach an issue'
              : unavailableIssueTrackerDescription(
                  firstListed.provider,
                  firstListed.statusPending,
                ),
        };
  return <ComposerPlusMenuContent {...props} issueTracker={issueTracker} />;
}

function ComposerPlusMenuContent({
  providerScope = 'mixed',
  pluginSelections,
  onSelectPlugin,
  issueTracker,
  ...props
}: Omit<ComposerPlusMenuProps, 'issueProjectId'> & {
  issueTracker: ComposerMenuIssueTracker | null;
}): JSX.Element {
  const [pluginsNeeded, setPluginsNeeded] = useState(false);
  const { cache: pluginCatalog } = useMarketplaceList({
    enabled: pluginsNeeded,
  });
  const plugins = useMemo(
    (): ComposerMenuPlugin[] =>
      pluginsNeeded
        ? (pluginCatalog?.marketplaces ?? []).flatMap((marketplace) =>
            marketplace.plugins
              .filter(
                (plugin) =>
                  !pluginNeedsInstall(plugin) &&
                  getUnsupportedReason(
                    plugin.providerSupport,
                    providerScope,
                  ) === null,
              )
              .map((plugin) => ({
                marketplaceId: marketplace.id,
                pluginName: plugin.name,
                label: plugin.displayName ?? plugin.name,
                ...(plugin.description === undefined
                  ? {}
                  : { description: plugin.description }),
                icon: <ComposerPluginLogo logoUrl={plugin.logoUrl} />,
                enabled: !!pluginSelections?.pluginRefs.some(
                  (ref) =>
                    ref.marketplaceId === marketplace.id &&
                    ref.pluginName === plugin.name,
                ),
              })),
          )
        : [],
    [pluginsNeeded, pluginCatalog, providerScope, pluginSelections],
  );
  return (
    <ComposerMenu
      {...props}
      issueTracker={issueTracker}
      isSkillCommand={isSkillCommand}
      commandKey={commandKey}
      plugins={plugins}
      onPluginsNeededChange={setPluginsNeeded}
      onSelectPlugin={onSelectPlugin}
    />
  );
}

function ComposerPluginLogo({ logoUrl }: { logoUrl?: string }): JSX.Element {
  const src = useSafeRemoteImageUrl(logoUrl);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  return src && src !== failedSrc ? (
    <img
      src={src}
      alt=""
      width={16}
      height={16}
      className="shrink-0 object-contain"
      onError={() => setFailedSrc(src)}
    />
  ) : (
    <PluginsIcon />
  );
}
