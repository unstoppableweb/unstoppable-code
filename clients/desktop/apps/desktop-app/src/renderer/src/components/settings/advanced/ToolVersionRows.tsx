import { type JSX, useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { DependencyVersions } from '@canopy/desktop-shared/types';
import {
  SettingsMarkLabel,
  SettingsRowsValue,
  Skeleton,
} from '@canopy/ui-shared/components';
import {
  ClaudeIcon,
  CodexIcon,
  GitHubIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { SettingsRow } from '../SettingsLayout';

/** A sample version the loading skeleton measures in a version's place. */
const SAMPLE_VERSION = '1.2.30';

interface ToolVersionRowProps {
  readonly mark: JSX.Element;
  readonly label: string;
  readonly version: string | undefined;
  readonly loaded: boolean;
}

function ToolVersionRow({
  mark,
  label,
  version,
  loaded,
}: ToolVersionRowProps): JSX.Element {
  return (
    <SettingsRow
      fact
      label={<SettingsMarkLabel mark={mark} title={label} />}
      control={
        loaded ? (
          <SettingsRowsValue mono>{version ?? 'Unknown'}</SettingsRowsValue>
        ) : (
          // The version on its way: a sample of its real text, measured.
          <Skeleton
            loading
            label={`Loading ${label} version`}
            className="inline-block"
          >
            <SettingsRowsValue mono>{SAMPLE_VERSION}</SettingsRowsValue>
          </Skeleton>
        )
      }
    />
  );
}

/**
 * Settings › Advanced › Diagnostics › Versions: the versions of the tools
 * the app runs agents and Git through, for bug reports.
 */
export function ToolVersionRows(): JSX.Element {
  const [versions, setVersions] = useState<DependencyVersions | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void window.api.update
      .getDependencyVersions()
      .then((next) => {
        if (!cancelled) setVersions(next);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
      })
      .finally(() => {
        if (!cancelled) setLoaded(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  const rows: readonly {
    readonly label: string;
    readonly mark: JSX.Element;
    readonly version: string | undefined;
  }[] = [
    {
      label: 'Claude CLI',
      mark: <ClaudeIcon size="md" />,
      version: versions?.claudeCli,
    },
    {
      label: 'Claude SDK',
      mark: <ClaudeIcon size="md" />,
      version: versions?.claudeSdk,
    },
    {
      label: 'Codex CLI',
      mark: <CodexIcon size="md" />,
      version: versions?.codexCli,
    },
    {
      label: 'GitHub CLI',
      mark: <GitHubIcon size="md" />,
      version: versions?.ghCli,
    },
    {
      label: 'Octokit',
      mark: <GitHubIcon size="md" />,
      version: versions?.octokit,
    },
    {
      label: 'RTK CLI',
      mark: <TerminalIcon size="md" />,
      version: versions?.rtkCli,
    },
  ];

  return (
    <>
      {rows.map((row) => (
        <ToolVersionRow
          key={row.label}
          mark={row.mark}
          label={row.label}
          version={row.version}
          loaded={loaded}
        />
      ))}
    </>
  );
}
