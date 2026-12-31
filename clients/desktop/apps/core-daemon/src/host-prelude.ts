import './user-default-owner';
import { runRequestedExecutionHostShell } from '@canopy/core-platform/execution-host/shell';
import { daemonExecutionHostEntries } from './execution-host-entries';

runRequestedExecutionHostShell(
  process.argv.slice(2),
  daemonExecutionHostEntries(),
);
