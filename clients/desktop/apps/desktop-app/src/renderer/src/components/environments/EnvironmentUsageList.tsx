import { Fragment, type JSX, type ReactNode, useMemo } from 'react';
import type {
  EnvironmentConfigView,
  EnvironmentRuntime,
} from '@canopy/desktop-shared/types';
import { getEnvironmentUsage } from '@canopy/desktop-shared/lib/user-environment';
import { BranchIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  AgentIcon,
  CommandIcon,
  FolderIcon,
  PipelineIcon,
} from '@canopy/ui-shared/icons';
import { BrandLogo } from '@/components/BrandLogo';
import { brandText } from '@/lib/brand';
import {
  EmptyStateText,
  SettingsButtonRow,
} from '@canopy/ui-shared/components';
import {
  SettingsGroup,
  SettingsRow,
} from '@/components/settings/SettingsLayout';

export interface EnvironmentUsageWorkspace {
  id: string;
  name: string;
  workspaceKind: 'code' | 'cowork';
}

interface EnvironmentUsageListProps {
  environmentId: string | null;
  config: EnvironmentConfigView;
  workspaces: ReadonlyArray<EnvironmentUsageWorkspace>;
  onSelectEnvironment?: (environmentId: string) => void;
  onOpenWorkspaceSettings?: (workspaceId: string) => void;
  onOpenGlobalDefaults?: () => void;
}

const NOT_ASSIGNED_TEXT = 'Not assigned to any runtime.';

const RUNTIME_LABEL: Record<EnvironmentRuntime, string> = {
  canopy: brandText.shortName,
  agent: 'Agent',
  pipeline: 'Workflow',
};

const RUNTIME_GLYPHS: Readonly<Record<EnvironmentRuntime, JSX.Element>> = {
  canopy: (
    <BrandLogo
      width={14}
      height={14}
      className="shrink-0 fg-secondary"
      aria-hidden={true}
    />
  ),
  agent: <AgentIcon className="shrink-0 fg-secondary" />,
  pipeline: <PipelineIcon className="shrink-0 fg-secondary" />,
};

interface RuntimeRow {
  kind: 'runtime';
  id: string;
  scope: string;
  scopeKind: 'global' | 'workspace';
  runtime: EnvironmentRuntime;
  workspaceId?: string;
  workspaceKind?: 'code' | 'cowork';
}

interface ParentRow {
  kind: 'parent';
  id: string;
  childEnvironmentId: string;
  childName: string;
}

type UsageRow = RuntimeRow | ParentRow;

export function EnvironmentUsageList({
  environmentId,
  config,
  workspaces,
  onSelectEnvironment,
  onOpenWorkspaceSettings,
  onOpenGlobalDefaults,
}: EnvironmentUsageListProps): JSX.Element {
  const { hasRuntimeAssignment, rows } = useMemo(() => {
    if (!environmentId)
      return {
        hasRuntimeAssignment: false,
        rows: [] as UsageRow[],
      };
    const usage = getEnvironmentUsage(
      config,
      workspaces.map((workspace) => ({
        id: workspace.id,
        name: workspace.name,
      })),
    );
    const entries = usage.filter(
      (entry) => entry.environmentId === environmentId,
    );
    const workspaceKindById = new Map(
      workspaces.map((workspace) => [workspace.id, workspace.workspaceKind]),
    );
    const hasRuntimeAssignment = entries.some(
      (entry) =>
        entry.kind === 'global-runtime' || entry.kind === 'workspace-runtime',
    );
    const rows: UsageRow[] = [];
    entries.forEach((entry, index) => {
      if (entry.kind === 'global-runtime' && entry.runtime) {
        rows.push({
          kind: 'runtime',
          id: `global-${entry.runtime}-${index}`,
          scope: 'Global',
          scopeKind: 'global',
          runtime: entry.runtime,
        });
        return;
      }
      if (entry.kind === 'workspace-runtime' && entry.runtime) {
        const name = entry.workspaceName ?? entry.workspaceId ?? 'Project';
        rows.push({
          kind: 'runtime',
          id: `${entry.workspaceId}-${entry.runtime}-${index}`,
          scope: name,
          scopeKind: 'workspace',
          runtime: entry.runtime,
          workspaceId: entry.workspaceId,
          workspaceKind:
            workspaceKindById.get(entry.workspaceId ?? '') ?? 'code',
        });
        return;
      }
      if (entry.kind === 'parent' && entry.childEnvironmentId) {
        const child = config.environments.find(
          (environment) => environment.id === entry.childEnvironmentId,
        );
        rows.push({
          kind: 'parent',
          id: `parent-${entry.childEnvironmentId}-${index}`,
          childEnvironmentId: entry.childEnvironmentId,
          childName: child?.name ?? entry.childEnvironmentId,
        });
      }
    });
    return { hasRuntimeAssignment, rows };
  }, [config, environmentId, workspaces]);

  if (rows.length === 0) {
    return (
      <p className="text-s text-pretty" data-testid="environment-usage-empty">
        <EmptyStateText title={NOT_ASSIGNED_TEXT} />
      </p>
    );
  }

  return (
    <SettingsGroup dataTestId="environment-usage-list">
      {!hasRuntimeAssignment && (
        <p
          className="text-s fg-secondary"
          data-testid="environment-usage-empty"
        >
          {NOT_ASSIGNED_TEXT}
        </p>
      )}
      {rows.map((row) => (
        <Fragment key={row.id}>
          {renderRow(row, {
            onSelectEnvironment,
            onOpenWorkspaceSettings,
            onOpenGlobalDefaults,
          })}
        </Fragment>
      ))}
    </SettingsGroup>
  );
}

function UsageLabel({ children }: { children: ReactNode }): JSX.Element {
  return <span className="flex min-w-0 items-center gap-2">{children}</span>;
}

interface RowCallbacks {
  onSelectEnvironment?: (environmentId: string) => void;
  onOpenWorkspaceSettings?: (workspaceId: string) => void;
  onOpenGlobalDefaults?: () => void;
}

function renderRow(row: UsageRow, callbacks: RowCallbacks): ReactNode {
  if (row.kind === 'runtime') {
    const runtimeLabel = `${RUNTIME_LABEL[row.runtime]} Runtime`;
    const fullLabel = `${row.scope} · ${runtimeLabel}`;
    const inner = (
      <>
        {row.scopeKind === 'workspace' && (
          <>
            {row.workspaceKind === 'cowork' ? (
              <FolderIcon
                className="shrink-0 fg-secondary"
                data-testid="environment-usage-workspace-icon-cowork"
              />
            ) : (
              <BranchIcon
                size="md"
                className="shrink-0 fg-secondary"
                data-testid="environment-usage-workspace-icon-code"
              />
            )}
          </>
        )}
        <span className="truncate" title={row.scope}>
          {row.scope}
        </span>
        <span className="fg-secondary">·</span>
        {RUNTIME_GLYPHS[row.runtime]}
        <span className="truncate" title={runtimeLabel}>
          {runtimeLabel}
        </span>
      </>
    );
    const handler =
      row.scopeKind === 'global'
        ? callbacks.onOpenGlobalDefaults
        : row.workspaceId !== undefined && callbacks.onOpenWorkspaceSettings
          ? (): void =>
              callbacks.onOpenWorkspaceSettings?.(row.workspaceId ?? '')
          : undefined;
    if (handler) {
      return (
        <SettingsButtonRow
          trailing="open"
          tooltip={fullLabel}
          label={<UsageLabel>{inner}</UsageLabel>}
          onClick={handler}
          data-testid={
            row.scopeKind === 'global'
              ? `environment-usage-global-${row.runtime}`
              : `environment-usage-workspace-${row.workspaceId ?? ''}-${row.runtime}`
          }
        />
      );
    }
    return <SettingsRow label={<UsageLabel>{inner}</UsageLabel>} />;
  }
  const fullLabel = `Parent of ${row.childName}`;
  const inner = (
    <>
      <CommandIcon className="shrink-0 fg-secondary" />
      <span className="truncate">{fullLabel}</span>
    </>
  );
  if (callbacks.onSelectEnvironment) {
    return (
      <SettingsButtonRow
        trailing="open"
        tooltip={fullLabel}
        label={<UsageLabel>{inner}</UsageLabel>}
        onClick={() => callbacks.onSelectEnvironment?.(row.childEnvironmentId)}
        data-testid={`environment-usage-parent-${row.childEnvironmentId}`}
      />
    );
  }
  return <SettingsRow label={<UsageLabel>{inner}</UsageLabel>} />;
}
