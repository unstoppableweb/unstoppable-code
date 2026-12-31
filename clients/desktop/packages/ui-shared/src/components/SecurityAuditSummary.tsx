import type { JSX } from 'react';
import type { SkillRiskInfo } from '@canopy/protocol/skills';
import { RiskBadge } from './RiskBadge';

export interface SecurityAuditSummaryProps {
  audit: SkillRiskInfo;
  dataTestId?: string;
}

export function SecurityAuditSummary({
  audit,
  dataTestId,
}: SecurityAuditSummaryProps): JSX.Element {
  if (audit.level === 'unknown') {
    return <span data-testid={dataTestId}>Security scan: not available</span>;
  }
  const alerts = audit.socketAlerts ?? 0;
  return (
    <span className="inline-flex items-center gap-1.5" data-testid={dataTestId}>
      <span>Security scan:</span>
      <RiskBadge level={audit.level} variant="inline" />
      {alerts > 0 && (
        <span>
          {alerts} Socket {alerts === 1 ? 'alert' : 'alerts'}
        </span>
      )}
    </span>
  );
}
