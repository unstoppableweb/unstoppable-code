import { useState, type JSX } from 'react';
import {
  OrchestratorRetentionRows,
  SettingsRowsGroup,
} from '@canopy/ui-shared/components';
import { SpecimenPanel } from './componentsLabParts';

function Retention({
  deletesIdleChats,
  loading = false,
  prefix,
}: {
  readonly deletesIdleChats: boolean;
  readonly loading?: boolean;
  readonly prefix: string;
}): JSX.Element {
  const [retentionDays, setRetentionDays] = useState(30);
  const [enabled, setEnabled] = useState(deletesIdleChats);
  const [idleDays, setIdleDays] = useState(7);
  return (
    <div className="max-w-120">
      <SettingsRowsGroup surface="compact">
        <OrchestratorRetentionRows
          retentionDays={retentionDays}
          onRetentionDaysChange={setRetentionDays}
          maxDays={365}
          fallbackRetentionDays={30}
          autoArchiveEnabled={enabled}
          autoArchiveDays={idleDays}
          fallbackAutoArchiveDays={7}
          onAutoArchiveEnabledChange={setEnabled}
          onAutoArchiveDaysChange={setIdleDays}
          loading={loading}
          testIdPrefix={prefix}
        />
      </SettingsRowsGroup>
    </div>
  );
}

export function OrchestratorRetentionSpecimen(): JSX.Element {
  return (
    <div className="flex flex-col gap-6">
      <SpecimenPanel title="Idle chats are kept">
        <Retention deletesIdleChats={false} prefix="lab-retention-keep" />
      </SpecimenPanel>
      <SpecimenPanel
        title="Idle chats are deleted"
        hint="Turning it on adds the row with the number of days"
      >
        <Retention deletesIdleChats prefix="lab-retention-delete" />
      </SpecimenPanel>
      <SpecimenPanel title="Loading">
        <Retention
          deletesIdleChats={false}
          loading
          prefix="lab-retention-loading"
        />
      </SpecimenPanel>
    </div>
  );
}
