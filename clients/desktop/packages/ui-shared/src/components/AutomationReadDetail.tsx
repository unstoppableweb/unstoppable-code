'use client';

import type { JSX, ReactNode } from 'react';
import type { SharedAutomationDocument } from '@canopy/protocol/automations';
import { REPLAY_BLOCK_CLASS, REPLAY_MASK_CLASS } from '../lib/replay-privacy';
import { AutomationDefinitionSummary } from './AutomationDefinitionSummary';
import {
  CapabilityDetailLayout,
  DetailVersionUpdateFact,
} from './CapabilityDetailLayout';
import { ComponentSection } from './ComponentSection';
import { DetailFact } from './DetailFact';
import { useItemStateMarks } from './ItemStateMark';
import { DetailEntityTypeProvider } from './MarketplaceTypeLabel';

export interface AutomationReadDetailProps {
  readonly name: string;
  readonly description?: string;
  readonly logo: ReactNode;
  readonly publisher?: ReactNode;
  readonly actions?: ReactNode;
  readonly actionsNotice?: ReactNode;
  readonly source?: string;
  readonly sourceIsPerson?: boolean;
  readonly schedule?: { readonly value: string; readonly suggested?: boolean };
  readonly lastRun?: ReactNode;
  readonly nextRun?: string;
  readonly version?: ReactNode;
  readonly verifiedCurrent?: boolean;
  readonly notice?: ReactNode;
  readonly definition?: SharedAutomationDocument;
  readonly summary?: string;
  readonly contentsNotice?: ReactNode;
  readonly settings?: ReactNode;
  readonly related?: ReactNode;
  readonly dataTestId?: string;
  readonly botsOn?: boolean;
}

export function AutomationReadDetail({
  name,
  description,
  logo,
  publisher,
  actions,
  actionsNotice,
  source,
  sourceIsPerson = false,
  schedule,
  lastRun,
  nextRun,
  version,
  verifiedCurrent = false,
  notice,
  definition,
  summary,
  contentsNotice,
  settings,
  related,
  dataTestId = 'automation-detail',
  botsOn = false,
}: AutomationReadDetailProps): JSX.Element {
  const marks = useItemStateMarks();
  return (
    <DetailEntityTypeProvider kind="automation">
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
            <DetailFact label="Source" testId="automation-detail-source">
              <span className={sourceIsPerson ? REPLAY_MASK_CLASS : undefined}>
                {source}
              </span>
            </DetailFact>
          ) : undefined,
          version:
            version ??
            (marks ? (
              <DetailVersionUpdateFact
                testId="automation-catalog-update"
                update={{ state: verifiedCurrent ? 'current' : 'unknown' }}
              />
            ) : undefined),
          entity:
            schedule || lastRun || nextRun ? (
              <>
                {schedule && (
                  <DetailFact
                    label={
                      schedule.suggested ? 'Suggested schedule' : 'Schedule'
                    }
                    testId="automation-detail-schedule"
                  >
                    {schedule.value}
                  </DetailFact>
                )}
                {lastRun && (
                  <DetailFact
                    label="Last run"
                    testId="automation-detail-last-run"
                  >
                    {lastRun}
                  </DetailFact>
                )}
                {nextRun && (
                  <DetailFact
                    label="Next run"
                    testId="automation-detail-next-run"
                  >
                    {nextRun}
                  </DetailFact>
                )}
              </>
            ) : undefined,
        }}
        contents={
          !contentsNotice && definition ? (
            <AutomationDefinitionSummary
              automation={definition}
              botsOn={botsOn}
            />
          ) : (
            <ComponentSection title="What it does">
              {contentsNotice ??
                (summary ? (
                  <p
                    className={`${REPLAY_BLOCK_CLASS} text-s fg-secondary`}
                    data-testid="automation-detail-summary"
                  >
                    {summary}
                  </p>
                ) : (
                  <p className="text-s fg-secondary">
                    No summary for this workflow yet.
                  </p>
                ))}
            </ComponentSection>
          )
        }
        settings={settings}
        related={related}
      />
    </DetailEntityTypeProvider>
  );
}
