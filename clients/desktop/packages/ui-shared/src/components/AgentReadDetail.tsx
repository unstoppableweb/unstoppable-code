'use client';

import {
  useEffect,
  useState,
  type ComponentType,
  type JSX,
  type ReactNode,
} from 'react';
import type { ShareablePluginRef } from '@canopy/protocol/plugins';
import type { UnifiedPluginEntry } from '../lib/unified-plugin-entry';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { AgentInstructionsMarkdown } from './AgentDefinitionSummary';
import { CapabilityDetailLayout } from './CapabilityDetailLayout';
import { ComponentSection } from './ComponentSection';
import { DataTable } from '../primitives/DataTable';
import { DetailFact } from './DetailFact';
import { CustomizeInstalledList } from './CustomizeInstalledList';
import { CustomizeInstalledRow } from './CustomizeInstalledRow';
import { TabBar } from '../primitives/TabBar';
import { MacbookIcon } from '../icons/AppIcons';
import { HelpHint } from './HelpHint';
import type { McpServerLogoProps } from './McpServerLogo';
import { DetailEntityTypeProvider } from './MarketplaceTypeLabel';

export interface AgentReadDetailItem {
  readonly key: string;
  readonly label: string;
}

export function sharedAgentDetailItems(
  plugins: readonly ShareablePluginRef[],
): AgentReadDetailItem[] {
  return plugins.map((ref) => ({
    key: JSON.stringify(ref),
    label:
      ref.type === 'skill'
        ? `Skill: ${ref.skill_name}`
        : `Plugin: ${ref.plugin_name}`,
  }));
}

const DEFAULT_MODEL_HINT =
  'The model this preset starts with. You can change it from the model menu while you chat.';

const SOURCE_HINTS: Readonly<Partial<Record<string, string>>> = {
  Local: 'Saved on this computer. Only you can use it until you share it.',
  Shared: 'Shared with you or by you. Install it to use it in your chats.',
};

function splitItemLabel(label: string): { type: string; name: string } {
  const at = label.indexOf(': ');
  return at > 0
    ? { type: label.slice(0, at), name: label.slice(at + 2) }
    : { type: '', name: label };
}

type AgentDetailTab = 'instructions' | 'items';

const tabToRestore = new Map<string, AgentDetailTab>();

export function clearAgentDetailTabRestore(): void {
  tabToRestore.clear();
}

function AgentItems({
  items,
  entries,
  unresolved,
  onOpen,
  McpServerLogoComponent,
}: {
  items: readonly AgentReadDetailItem[];
  entries: readonly UnifiedPluginEntry[] | undefined;
  unresolved: readonly string[] | undefined;
  onOpen: ((entry: UnifiedPluginEntry) => void) | undefined;
  McpServerLogoComponent: ComponentType<McpServerLogoProps> | undefined;
}): JSX.Element {
  if (!entries) {
    return (
      <DataTable
        caption="Plugins and skills"
        testId="agent-detail-items"
        rows={items}
        rowKey={(item) => item.key}
        emptyLabel="No plugins or skills required"
        columns={[
          {
            key: 'type',
            header: 'Type',
            render: (item) => (
              <span className="fg-secondary">
                {splitItemLabel(item.label).type}
              </span>
            ),
          },
          {
            key: 'name',
            header: 'Name',
            overflow: 'wrap',
            render: (item) => (
              <span className={`font-medium ${REPLAY_BLOCK_CLASS}`}>
                {splitItemLabel(item.label).name}
              </span>
            ),
          },
        ]}
      />
    );
  }
  return (
    <div data-testid="agent-detail-items" className="flex flex-col gap-3">
      {entries.length === 0 && (unresolved?.length ?? 0) === 0 ? (
        <p className="text-s fg-secondary">No plugins or skills required</p>
      ) : (
        <CustomizeInstalledList
          sectionId="agent-items"
          entries={[...entries]}
          renderRow={(entry) => (
            <CustomizeInstalledRow
              entry={entry}
              sectionId="agent-items"
              discovery
              showEntryType
              onSelect={(picked) => onOpen?.(picked)}
              {...(McpServerLogoComponent ? { McpServerLogoComponent } : {})}
            />
          )}
        />
      )}
      {(unresolved?.length ?? 0) > 0 && (
        <p
          data-testid="agent-detail-items-unresolved"
          className={`text-xs fg-tertiary ${REPLAY_BLOCK_CLASS}`}
        >
          {`Not in Customize any more: ${unresolved?.join(', ')}`}
        </p>
      )}
    </div>
  );
}

export interface AgentReadDetailProps {
  readonly name: string;
  readonly entityId?: string;
  readonly description?: string;
  readonly logo: ReactNode;
  readonly publisher?: ReactNode;
  readonly actions?: ReactNode;
  readonly actionsNotice?: ReactNode;
  readonly source?: string;
  readonly baseModel?: string;
  readonly baseModelIcon?: ReactNode;
  readonly notice?: ReactNode;
  readonly items: readonly AgentReadDetailItem[];
  readonly itemEntries?: readonly UnifiedPluginEntry[];
  readonly unresolvedItems?: readonly string[];
  readonly onOpenItem?: (entry: UnifiedPluginEntry) => void;
  readonly McpServerLogoComponent?: ComponentType<McpServerLogoProps>;
  readonly instructions: string;
  readonly contentsNotice?: ReactNode;
  readonly settings?: ReactNode;
  readonly related?: ReactNode;
  readonly dataTestId?: string;
}

export function AgentReadDetail({
  name,
  entityId,
  description,
  logo,
  publisher,
  actions,
  actionsNotice,
  source,
  baseModel,
  baseModelIcon,
  notice,
  items,
  itemEntries,
  unresolvedItems,
  onOpenItem,
  McpServerLogoComponent,
  instructions,
  contentsNotice,
  settings,
  related,
  dataTestId = 'agent-detail',
}: AgentReadDetailProps): JSX.Element {
  const identity = entityId ?? name;
  const [picked, setPicked] = useState<{
    readonly identity: string;
    readonly tab: AgentDetailTab;
  }>(() => ({
    identity,
    tab:
      (entityId === undefined ? undefined : tabToRestore.get(entityId)) ??
      'instructions',
  }));
  const tab = picked.identity === identity ? picked.tab : 'instructions';
  const setTab = (next: AgentDetailTab): void => {
    setPicked({ identity, tab: next });
  };
  useEffect(() => {
    if (entityId !== undefined) tabToRestore.delete(entityId);
  }, [entityId]);
  const openItem = onOpenItem
    ? (entry: UnifiedPluginEntry): void => {
        if (entityId !== undefined) tabToRestore.set(entityId, 'items');
        onOpenItem(entry);
      }
    : undefined;
  const sourceHint = source === undefined ? undefined : SOURCE_HINTS[source];
  return (
    <DetailEntityTypeProvider kind="agent">
      <CapabilityDetailLayout
        dataTestId={dataTestId}
        logo={
          <span className={`inline-flex shrink-0 ${REPLAY_MASK_CLASS}`}>
            {logo}
          </span>
        }
        title={<span className={REPLAY_MASK_CLASS}>{name}</span>}
        titleId="plugin-detail-title"
        publisher={publisher}
        actions={actions}
        actionsNotice={actionsNotice}
        description={description || undefined}
        descriptionReplay="block"
        factsFooter={notice}
        facts={{
          source: source ? (
            <DetailFact label="Source" testId="agent-detail-source">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {source === 'Local' && (
                  <MacbookIcon
                    size={14}
                    aria-hidden="true"
                    className="shrink-0 fg-secondary"
                  />
                )}
                {source}
                {sourceHint !== undefined && (
                  <HelpHint
                    label="Source"
                    help={sourceHint}
                    testId="agent-detail-source-hint"
                  />
                )}
              </span>
            </DetailFact>
          ) : undefined,
          entity: baseModel ? (
            <DetailFact label="Default model" testId="agent-detail-base-model">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {baseModelIcon}
                {baseModel}
                <HelpHint
                  label="Default model"
                  help={DEFAULT_MODEL_HINT}
                  testId="agent-detail-base-model-hint"
                />
              </span>
            </DetailFact>
          ) : undefined,
        }}
        contents={
          contentsNotice ? (
            <ComponentSection title="Plugins and skills">
              {contentsNotice}
            </ComponentSection>
          ) : (
            <div data-testid="agent-detail-tabs-section">
              <TabBar
                items={[
                  {
                    id: 'instructions',
                    label: 'Instructions',
                    dataTestId: 'agent-detail-tab-instructions',
                    tabId: 'agent-detail-tab-instructions-id',
                    panelId: 'agent-detail-panel',
                  },
                  {
                    id: 'items',
                    label: 'Plugins & skills',
                    count: itemEntries
                      ? itemEntries.length + (unresolvedItems?.length ?? 0)
                      : items.length,
                    dataTestId: 'agent-detail-tab-items',
                    tabId: 'agent-detail-tab-items-id',
                    panelId: 'agent-detail-panel',
                  },
                ]}
                value={tab}
                onChange={setTab}
                label="Model preset details"
                panelId="agent-detail-panel"
                dataTestId="agent-detail-tabs"
              />
              <div
                id="agent-detail-panel"
                role="tabpanel"
                aria-labelledby={`agent-detail-tab-${tab}-id`}
                className="pt-4"
              >
                {tab === 'instructions' ? (
                  <div className={REPLAY_BLOCK_CLASS}>
                    <AgentInstructionsMarkdown
                      instructions={instructions}
                      dataTestId="agent-detail-instructions"
                      scroll={false}
                    />
                  </div>
                ) : (
                  <AgentItems
                    items={items}
                    entries={itemEntries}
                    unresolved={unresolvedItems}
                    onOpen={openItem}
                    McpServerLogoComponent={McpServerLogoComponent}
                  />
                )}
              </div>
            </div>
          )
        }
        settings={settings}
        related={related}
      />
    </DetailEntityTypeProvider>
  );
}
