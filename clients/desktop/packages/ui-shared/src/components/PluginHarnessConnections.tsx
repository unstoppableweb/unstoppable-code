import type { ComponentType, JSX, ReactNode, SVGProps } from 'react';
import type { AgentExecutionHarness } from '@canopy/protocol/models';
import { Button } from '../primitives/Button';
import { ComponentSection } from './ComponentSection';
import {
  CheckIcon,
  GitHubIcon,
  InfoIcon,
  RefreshIcon,
} from '../icons/AppIcons';
import { ClaudeLogo } from '../icons/ClaudeLogo';
import { CodexLogo } from '../icons/CodexLogo';
import { CursorLogo } from '../icons/CursorLogo';
import { OpenCodeLogo } from '../icons/OpenCodeLogo';
import { AntigravityLogo } from '../icons/AntigravityLogo';
import { DataTable } from '../primitives/DataTable';
import { Tooltip } from '../primitives/Tooltip';
import type {
  CustomizeHarnessSupportLabel,
  WorksWithMarketplace,
} from '../lib/customize-harness-rows';
import { REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { useItemStateMarks } from './ItemStateMark';
import { DetailFactError } from './CapabilityDetailLayout';

const HARNESSES: Readonly<
  Record<
    AgentExecutionHarness,
    { name: string; Logo: ComponentType<SVGProps<SVGSVGElement>> }
  >
> = {
  claude: { name: 'Claude', Logo: ClaudeLogo },
  codex: { name: 'Codex', Logo: CodexLogo },
  cursor: { name: 'Cursor', Logo: CursorLogo },
  copilot: { name: 'Copilot', Logo: GitHubIcon },
  opencode: { name: 'OpenCode', Logo: OpenCodeLogo },
  antigravity: { name: 'Antigravity', Logo: AntigravityLogo },
};

function harnessLogo(
  id: string,
): ComponentType<SVGProps<SVGSVGElement>> | undefined {
  return Object.entries(HARNESSES).find(([key]) => key === id)?.[1].Logo;
}

export function HarnessLogoList({
  harnesses,
}: {
  harnesses: readonly string[];
}): JSX.Element {
  return (
    <span
      className="flex h-5 items-center gap-1.5"
      data-testid="plugin-detail-harness-logos"
    >
      {Object.entries(HARNESSES)
        .filter(([id]) => harnesses.includes(id))
        .map(([id, { name, Logo }]) => (
          <Tooltip key={id} label={name}>
            <span aria-label={name} role="img" className="inline-flex">
              <Logo
                width={14}
                height={14}
                aria-hidden="true"
                className="shrink-0 fg-secondary"
              />
            </span>
          </Tooltip>
        ))}
    </span>
  );
}

export interface PluginHarnessConnectionRow {
  id: string;
  name: string;
  installation:
    | 'Installed'
    | 'Not installed'
    | 'Not supported'
    | 'Unknown until added'
    | 'Checking…';
  failureDetail?: string;
}

export interface PluginHarnessViaCopy {
  readonly name: string;
  readonly source?: string;
  readonly onOpen?: () => void;
}

export interface PluginMcpServerVia {
  readonly harness: string;
  readonly via: PluginHarnessViaCopy;
  readonly installed: boolean;
}

export function PluginHarnessVia({
  via,
  testId,
}: {
  via: PluginHarnessViaCopy;
  testId: string;
}): JSX.Element {
  const full = `via ${via.name}${via.source ? ` from ${via.source}` : ''}`;
  return (
    <span
      className="min-w-0 truncate text-left font-normal fg-tertiary"
      title={via.onOpen ? undefined : full}
      data-testid={testId}
    >
      {via.onOpen ? (
        <>
          <span title={full}>via </span>
          <Button variant="link" onClick={via.onOpen}>
            {via.name}
          </Button>
          {via.source ? (
            <span title={full}>{` from ${via.source}`}</span>
          ) : null}
        </>
      ) : (
        `via ${via.name}${via.source ? ` from ${via.source}` : ''}`
      )}
    </span>
  );
}

interface PluginHarnessConnectionsProps {
  rows: readonly (PluginHarnessConnectionRow & {
    readonly alternative?: {
      label: string;
      onOpen: () => void;
      iconOnly?: boolean;
    };
    readonly note?: string;
    readonly via?: PluginHarnessViaCopy;
    readonly control?: ReactNode;
    readonly error?: string;
    readonly supportLabel?: CustomizeHarnessSupportLabel;
    readonly marketplace?: WorksWithMarketplace;
  })[];
  caption?: string;
}

function installationRank({
  installation,
}: PluginHarnessConnectionRow): number {
  switch (installation) {
    case 'Installed':
      return 0;
    case 'Not installed':
      return 1;
    case 'Not supported':
      return 3;
    default:
      return 2;
  }
}

function MarketplaceCell({
  marketplace,
  testId,
}: {
  marketplace: WorksWithMarketplace | undefined;
  testId: string;
}): JSX.Element {
  const name = <span className={REPLAY_MASK_CLASS}>{marketplace?.name}</span>;
  return (
    <span data-testid={testId}>
      {marketplace?.onOpen ? (
        <Button variant="link" onClick={marketplace.onOpen}>
          {name}
        </Button>
      ) : (
        name
      )}
    </span>
  );
}

function HarnessSupportLabel({
  support,
  testId,
}: {
  support: CustomizeHarnessSupportLabel;
  testId: string;
}): JSX.Element {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 fg-secondary">
      <span data-testid={testId}>{support.label}</span>
      <Tooltip label={support.tip} showOnPress>
        <span
          tabIndex={0}
          role="img"
          aria-label={`${support.label}: ${support.tip}`}
          data-testid={`${testId}-info`}
          className="focus-ring relative inline-flex rounded-sm fg-tertiary before:absolute before:-inset-0.5 before:content-[''] pointer-coarse:before:-inset-y-4"
        >
          <InfoIcon size={14} aria-hidden="true" />
        </span>
      </Tooltip>
    </span>
  );
}

export type PluginWorksWithRow = PluginHarnessConnectionsProps['rows'][number];

export function PluginHarnessConnections({
  rows,
  caption = 'Plugin installation by harness',
}: PluginHarnessConnectionsProps): JSX.Element | null {
  const neutralText = useItemStateMarks();
  if (rows.length === 0) return null;
  const marketplaceColumn = rows.some((row) => row.marketplace !== undefined);
  const shownRows = marketplaceColumn
    ? [...rows].sort((a, b) => installationRank(a) - installationRank(b))
    : rows;
  return (
    <DataTable
      testId="plugin-harness-connections"
      caption={caption}
      layout="fixed"
      rows={shownRows}
      rowKey={(row) => row.id}
      rowAttributes={(row) => ({ 'data-testid': `plugin-harness-${row.id}` })}
      columns={[
        {
          key: 'harness',
          header: 'Harness',
          width: marketplaceColumn ? '24%' : '50%',
          rowHeader: true,
          overflow: 'wrap',
          render: (row) => {
            const Logo = harnessLogo(row.id);
            return (
              <span className="inline-flex items-center gap-2">
                {Logo && (
                  <Logo
                    width={14}
                    height={14}
                    aria-hidden="true"
                    className="shrink-0 fg-secondary"
                  />
                )}
                {row.name}
              </span>
            );
          },
        },
        ...(marketplaceColumn
          ? [
              {
                key: 'marketplace',
                header: 'Marketplace',
                width: '28%',
                overflow: 'wrap' as const,
                render: (row: PluginWorksWithRow): JSX.Element => (
                  <MarketplaceCell
                    marketplace={row.marketplace}
                    testId={`plugin-harness-${row.id}-marketplace`}
                  />
                ),
              },
            ]
          : []),
        {
          key: 'installation',
          header: 'Installation',
          align: 'right',
          overflow: marketplaceColumn ? 'wrap' : 'nowrap',
          tone: (row) =>
            neutralText
              ? row.installation === 'Installed'
                ? 'primary'
                : 'secondary'
              : row.installation === 'Installed'
                ? 'success'
                : 'secondary',
          render: (row) => (
            <span
              className={
                marketplaceColumn
                  ? 'inline-flex flex-wrap items-center justify-end gap-x-3 gap-y-1'
                  : row.via
                    ? 'flex min-w-0 items-center justify-end gap-3'
                    : 'inline-flex items-center justify-end gap-3'
              }
            >
              {row.via && !marketplaceColumn && (
                <PluginHarnessVia
                  via={row.via}
                  testId={`plugin-harness-${row.id}-via`}
                />
              )}
              {row.note && <span className="fg-tertiary">{row.note}</span>}
              {row.failureDetail !== undefined && (
                <DetailFactError
                  error="Couldn’t install"
                  detail={row.failureDetail}
                  testId={`plugin-harness-${row.id}-failure`}
                />
              )}
              {row.error && (
                <DetailFactError
                  error={row.error}
                  testId={`plugin-harness-${row.id}-error`}
                />
              )}
              {row.control}
              {row.alternative?.iconOnly ? (
                <Button
                  variant="ghost"
                  size="compact"
                  data-testid={`plugin-harness-${row.id}-alternative`}
                  aria-label={row.alternative.label}
                  onClick={row.alternative.onOpen}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <RefreshIcon size="xs" aria-hidden="true" />
                    Reinstall
                  </span>
                </Button>
              ) : (
                row.alternative && (
                  <Button
                    variant="link"
                    data-testid={`plugin-harness-${row.id}-alternative`}
                    onClick={row.alternative.onOpen}
                  >
                    {row.alternative.label}
                  </Button>
                )
              )}
              {row.supportLabel && (
                <HarnessSupportLabel
                  support={row.supportLabel}
                  testId={`plugin-harness-${row.id}-support`}
                />
              )}
              <span
                className="inline-flex shrink-0 items-center gap-1.5"
                data-testid={`plugin-harness-${row.id}-installation`}
              >
                {row.installation === 'Installed' && (
                  <CheckIcon
                    size={16}
                    className={`shrink-0${neutralText ? ' fg-success' : ''}`}
                    aria-hidden="true"
                  />
                )}
                {row.installation}
              </span>
            </span>
          ),
        },
      ]}
    />
  );
}

export function PluginWorksWith({
  rows,
  caption,
}: PluginHarnessConnectionsProps): JSX.Element | null {
  if (rows.length === 0) return null;
  return (
    <ComponentSection title="Works with">
      <PluginHarnessConnections rows={rows} caption={caption} />
    </ComponentSection>
  );
}
