import {
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type JSX,
} from 'react';
import { MCP_INSTALL_HARNESSES } from '@canopy/protocol/mcp-servers';
import {
  CustomizeEntryWorksWith,
  PluginWorksWith,
  type CustomizeLiveHarnesses,
} from '@canopy/ui-shared/components';
import { useClaudeAuthStatus } from '@/hooks/useClaudeAuthStatus';
import { useCodexAuthStatus } from '@/hooks/useCodexAuthStatus';
import { useCursorChatAvailable } from '@/hooks/useCursorChatAvailable';
import {
  HARNESS_DISCOVERY_WAIT_MS,
  useSetUpHarnesses,
} from '@/hooks/useSetUpHarnesses';

interface PluginHarnessStatusProps {
  installed: boolean;
}

/**
 * The harnesses the app reaches right now: signed-in Claude and Codex, and an
 * enabled Cursor. A Claude or Codex status still loading reads `null`.
 */
function useLiveHarnesses(): {
  claude: boolean | null;
  codex: boolean | null;
  cursor: boolean;
} {
  const claude = useClaudeAuthStatus();
  const codex = useCodexAuthStatus();
  const cursor = useCursorChatAvailable(true);
  return {
    claude: claude === null ? null : claude.authenticated,
    codex: codex === null ? null : codex.authenticated,
    cursor,
  };
}

/** Rows describe availability inside the app; the app itself is not a row. */
export function PluginHarnessStatus({
  installed,
}: PluginHarnessStatusProps): JSX.Element | null {
  const live = useLiveHarnesses();
  const harnesses = [
    ...(live.claude === true ? [{ id: 'claude', name: 'Claude' }] : []),
    ...(live.codex === true ? [{ id: 'codex', name: 'Codex' }] : []),
    ...(live.cursor ? [{ id: 'cursor', name: 'Cursor' }] : []),
  ];
  return (
    <PluginWorksWith
      rows={harnesses.map((harness) => ({
        id: harness.id,
        name: harness.name,
        installation: installed ? 'Installed' : 'Not installed',
      }))}
    />
  );
}

/**
 * New Customize's one Works with table for an MCP server, fed the harnesses
 * set up on this device, the same reading One Add records from (CAN-9843): a
 * harness not set up reads Not installed, and a server without compatibility
 * metadata that the app reaches in Cursor reads as working there.
 */
export function PluginLiveWorksWith({
  entry,
}: {
  readonly entry: ComponentProps<typeof CustomizeEntryWorksWith>['entry'];
}): JSX.Element | null {
  const setUp = useSetUpHarnesses(true);
  // A read still unanswered after Add's own wait reads not set up, as Add
  // would record it, instead of checking for ever.
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), HARNESS_DISCOVERY_WAIT_MS);
    return (): void => clearTimeout(timer);
  }, []);
  const liveHarnesses = useMemo(
    (): CustomizeLiveHarnesses =>
      Object.fromEntries(
        MCP_INSTALL_HARNESSES.map((harness) => [
          harness,
          setUp.harnesses.includes(harness)
            ? true
            : !waited && setUp.pending.includes(harness)
              ? null
              : false,
        ]),
      ),
    [setUp, waited],
  );
  return (
    <CustomizeEntryWorksWith entry={entry} liveHarnesses={liveHarnesses} />
  );
}
