import type { JSX } from 'react';
import { FormField, SettingsSelect } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  isAccountMcpInstanceConfigId,
  type AccountMcpConnection,
  type McpServerRef,
} from '@canopy/protocol/mcp-servers';
import {
  accountMcpAccountName,
  isDefaultAccountMcpConnection,
} from './accountMcpRows';

export interface AutomationSendAsAccount {
  readonly configId: string;
  readonly name: string;
  readonly isDefault: boolean;
}

export interface AutomationSendAsConnector {
  readonly serverKey: string;
  readonly connector: string;
  readonly accounts: readonly AutomationSendAsAccount[];
  readonly value: string | null;
  readonly optional?: true;
}

export interface AutomationSendAsProps {
  readonly connectors: readonly AutomationSendAsConnector[];
  readonly onChange: (serverKey: string, configId: string) => void;
  readonly disabled?: boolean;
  readonly subject?: 'automation' | 'step';
}

export function AutomationSendAs({
  connectors,
  onChange,
  disabled = false,
  subject = 'automation',
}: AutomationSendAsProps): JSX.Element | null {
  if (connectors.length === 0) return null;
  return (
    <div className="flex flex-col gap-3" data-testid="automation-send-as">
      {connectors.map((connector) => (
        <FormField
          key={connector.serverKey}
          label="Send as"
          labelMeta={connector.connector}
          description={
            connector.value === null
              ? subject === 'step'
                ? `Choose the ${connector.connector} account this step sends as. A scheduled run never picks one for you.`
                : `Choose the ${connector.connector} account this workflow acts as. A run never picks one for you.`
              : `Runs act as this ${connector.connector} account and stop if it's gone`
          }
          dataTestId={`automation-send-as-${connector.serverKey}`}
        >
          {(control) => (
            <SettingsSelect
              {...control}
              width="fit"
              disabled={disabled}
              value={connector.value}
              placeholder="Choose an account"
              onValueChange={(configId): void =>
                onChange(connector.serverKey, configId)
              }
              options={connector.accounts.map((account) => ({
                value: account.configId,
                label: account.isDefault
                  ? `${account.name} · Default`
                  : account.name,
              }))}
              replayPrivacy={{ blockClassName: REPLAY_BLOCK_CLASS }}
            />
          )}
        </FormField>
      ))}
    </div>
  );
}

export type AutomationSendAsConnection = Pick<
  AccountMcpConnection,
  'serverKey' | 'configId' | 'kind' | 'displayName' | 'label' | 'isDefault'
>;

export function automationSendAsConnectors(input: {
  readonly ownRefs: readonly McpServerRef[];
  readonly inheritedRefs?: readonly McpServerRef[];
  readonly collectionRefs?: readonly McpServerRef[];
  readonly pluginCuratedKeys?: readonly string[];
  readonly connections: readonly AutomationSendAsConnection[];
  readonly needsReplacement?: ReadonlySet<string>;
}): AutomationSendAsConnector[] {
  const curated = input.connections.filter((row) => row.kind === 'CURATED');
  const keys = new Set([
    ...input.ownRefs.map((ref) => ref.serverId),
    ...(input.inheritedRefs ?? []).map((ref) => ref.serverId),
    ...(input.collectionRefs ?? []).map((ref) => ref.serverId),
    ...(input.pluginCuratedKeys ?? []),
  ]);
  const single = (configIds: readonly string[]): string | null => {
    const distinct = new Set(configIds);
    return distinct.size === 1
      ? (distinct.values().next().value ?? null)
      : null;
  };
  const connectors: AutomationSendAsConnector[] = [];
  for (const key of keys) {
    const rows = curated.filter((row) => row.serverKey === key);
    if (
      rows.length === 0 ||
      (rows.length < 2 && !input.needsReplacement?.has(key))
    )
      continue;
    const namedIds = (refs: readonly McpServerRef[] | undefined): string[] =>
      rows
        .filter((row) =>
          (refs ?? []).some(
            (ref) => ref.serverId === key && ref.configId === row.configId,
          ),
        )
        .map((row) => row.configId);
    const ownNamed = namedIds(input.ownRefs);
    connectors.push({
      serverKey: key,
      connector: rows[0]?.displayName ?? key,
      accounts: rows.map((row) => ({
        configId: row.configId,
        name: accountMcpAccountName(row),
        isDefault: isDefaultAccountMcpConnection(row),
      })),
      value:
        input.needsReplacement?.has(key) ||
        ownNamed.length > 1 ||
        input.ownRefs.some(
          (ref) =>
            ref.serverId === key &&
            (isAccountMcpInstanceConfigId(ref.configId) ||
              ref.configId === 'default') &&
            !rows.some((row) => row.configId === ref.configId),
        )
          ? null
          : (ownNamed[0] ??
            single(
              [...(input.inheritedRefs ?? []), ...(input.collectionRefs ?? [])]
                .filter(
                  (ref) =>
                    ref.serverId === key &&
                    rows.some((row) => row.configId === ref.configId),
                )
                .map((ref) => ref.configId),
            )),
    });
  }
  return connectors;
}
