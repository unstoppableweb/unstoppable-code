import { useEffect } from 'react';
import {
  issueTrackerMcpServer,
  type IssueTrackerMcpServer,
} from './issue-tracker-agent-access';
import { useIssueTrackerAgentAccess } from './useIssueTrackerAgentAccess';

function ConnectedReturn({
  mcp,
  onConnected,
}: {
  readonly mcp: IssueTrackerMcpServer;
  readonly onConnected: () => void;
}): null {
  const connected = useIssueTrackerAgentAccess(mcp).kind === 'connected';
  useEffect(() => {
    if (connected) onConnected();
  }, [connected, onConnected]);
  return null;
}

export function IssueTrackerConnectedReturn({
  curatedKey,
  onConnected,
}: {
  readonly curatedKey: string;
  readonly onConnected: () => void;
}): React.JSX.Element | null {
  const mcp = issueTrackerMcpServer(curatedKey);
  return mcp ? <ConnectedReturn mcp={mcp} onConnected={onConnected} /> : null;
}
