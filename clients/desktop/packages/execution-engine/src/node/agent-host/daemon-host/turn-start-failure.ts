import { isOllamaModel } from '../../../model-catalog';
import {
  CodexAppServerJsonRpcError,
  CodexThreadPermissionsError,
  isCodexAppServerRequestTimeoutError,
} from '../../codex-runtime';

const NOT_SENT = "so your message wasn't sent.";

function codexStartFailure(error: unknown): string {
  if (error instanceof CodexThreadPermissionsError)
    return `Codex couldn't apply this chat's permissions, ${NOT_SENT} Send it again.`;
  if (error instanceof CodexAppServerJsonRpcError)
    return `Codex refused to start this turn, ${NOT_SENT} Check this chat's model and settings, then send your message again.`;
  const [reason = ''] = (error instanceof Error ? error.message : '').split(
    '\n',
    1,
  );
  if (/^spawn .+ (?:ENOENT|EACCES)$/.test(reason))
    return `Couldn't find the Codex program on this computer, ${NOT_SENT} Make sure Codex is installed and starts, then send your message again.`;
  if (
    isCodexAppServerRequestTimeoutError(error) ||
    reason.startsWith('Codex app-server did not respond to ')
  )
    return `Codex didn't answer in time while it was starting, ${NOT_SENT} Send it again.`;
  const closed =
    /^Codex app-server exited( \((?:exit code \d+|signal \w+)\))?/.exec(
      reason,
    ) ??
    /^Codex app-server output stream closed|\b(?:EPIPE|ECONNRESET)\b/.exec(
      reason,
    );
  return closed
    ? `Codex closed while it was starting${closed[1] ?? ''}, ${NOT_SENT} Make sure Codex starts on this computer, then send your message again.`
    : `Codex couldn't start, ${NOT_SENT} Send it again.`;
}

export function agentStartFailure(
  turn: { readonly providerId: string; readonly model: string | null },
  error?: unknown,
): string {
  if (!isOllamaModel(turn.model)) {
    if (turn.providerId === 'codex') return codexStartFailure(error);
    if (turn.providerId === 'claude')
      return `Claude couldn't start, ${NOT_SENT} Make sure Claude starts on this computer, then send your message again.`;
  }
  return `The agent couldn't start, ${NOT_SENT} Send it again.`;
}
