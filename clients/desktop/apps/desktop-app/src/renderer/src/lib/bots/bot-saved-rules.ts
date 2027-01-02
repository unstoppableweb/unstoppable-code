import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BotRuleRemoveResponse,
  BotRuleTarget,
  BotRulesListResponse,
} from '@canopy/desktop-shared/lib/bot-approvals';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  BOT_SAVED_RULES_COPY,
  botSavedRuleId,
  type BotSavedRule,
} from '@canopy/ui-app/bots';
import { useBotApprovalRowsEnabled } from '@/components/chat/bot-approval-rows';

type ListedRules = Extract<BotRulesListResponse, { kind: 'ok' }>;

export interface DesktopBotSavedRules {
  readonly enabled: boolean;
  readonly listed: ListedRules | null;
  readonly unavailable: boolean;
  readonly removing: ReadonlySet<string>;
  readonly problem: string | null;
  readonly remove: (rule: BotSavedRule) => void;
}

export function botSavedRulesFor(
  listed: ListedRules,
  botId: string | null,
): BotSavedRule[] {
  const mine = (id: string): boolean => botId === null || id === botId;
  return [
    ...listed.uploadRules
      .filter((rule) => mine(rule.botId))
      .map((rule): BotSavedRule => ({
        kind: 'upload',
        ruleId: rule.ruleId,
        botId: rule.botId,
        origin: rule.origin,
        path: rule.path,
      })),
    ...(botId === null
      ? []
      : listed.exceptions
          .filter((exception) => mine(exception.botId))
          .map((exception): BotSavedRule => ({
            kind: 'mode-exception',
            botId: exception.botId,
            actionKey: exception.actionKey,
          }))),
  ];
}

function targetFor(
  rule: BotSavedRule,
  listed: ListedRules,
): BotRuleTarget | null {
  if (rule.kind === 'upload') return { kind: 'upload', ruleId: rule.ruleId };
  const exception = listed.exceptions.find(
    (candidate) =>
      candidate.botId === rule.botId && candidate.actionKey === rule.actionKey,
  );
  return exception === undefined
    ? null
    : {
        kind: 'mode-exception',
        botId: exception.botId,
        actionKey: exception.actionKey,
        scope: exception.scope,
      };
}

export function useDesktopBotSavedRules(): DesktopBotSavedRules {
  const enabled = useBotApprovalRowsEnabled();
  const [listed, setListed] = useState<ListedRules | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [removing, setRemoving] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const seq = useRef(0);

  const load = useCallback((): void => {
    const mine = ++seq.current;
    void window.api.botApprovals
      .listRules()
      .catch((error: unknown): BotRulesListResponse => {
        reportClientAppError(error);
        return { kind: 'unavailable' };
      })
      .then((reply) => {
        if (mine !== seq.current) return;
        if (reply.kind === 'ok') {
          setListed(reply);
          setUnavailable(false);
        } else setUnavailable(true);
      });
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    load();
    return window.api.botApprovals.onRulesChanged(load);
  }, [enabled, load]);

  const remove = useCallback(
    (rule: BotSavedRule): void => {
      if (listed === null) return;
      const id = botSavedRuleId(rule);
      const target = targetFor(rule, listed);
      if (target === null) return;
      setProblem(null);
      setRemoving((current) => new Set(current).add(id));
      void window.api.botApprovals
        .removeRule(target)
        .catch((error: unknown): BotRuleRemoveResponse => {
          reportClientAppError(error);
          return { kind: 'unavailable' };
        })
        .then((reply) => {
          if (reply.kind !== 'removed' && reply.kind !== 'not_found')
            setProblem(BOT_SAVED_RULES_COPY.removeFailed);
          load();
        })
        .finally(() => {
          setRemoving((current) => {
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        });
    },
    [listed, load],
  );

  return { enabled, listed, unavailable, removing, problem, remove };
}
