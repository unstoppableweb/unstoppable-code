export interface PipelineStatusReason {
  readonly id: string;
  readonly kind: string;
  readonly provider?: string;
  readonly code: string;
  readonly resets_at?: string;
  readonly account_scope?: string;
}

export interface PipelineStatusReasonGroup {
  key: string;
  reasons: PipelineStatusReason[];
  heading: string;
  helper: string;
}

function ranOutOfAiCredits(reason: PipelineStatusReason): boolean {
  return (
    reason.code === 'credits_depleted' && reason.account_scope === 'ai_credits'
  );
}

function ranOutOfNativeCredits(reason: PipelineStatusReason): boolean {
  return (
    reason.code === 'credits_depleted' && reason.account_scope === 'native'
  );
}

function providerLabel(reason: PipelineStatusReason): string {
  return reason.provider === 'claude'
    ? 'Claude'
    : reason.provider === 'codex'
      ? 'Codex'
      : reason.provider === 'ollama'
        ? 'Ollama'
        : 'Provider';
}

export function formatPipelineReasonResetTime(iso: string): string {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(iso));
}

export const PIPELINE_RESUME_HELPER =
  'Resume this run when you are ready. Completed steps will be retained.';

export function pipelineStatusReasonCopy(reason: PipelineStatusReason): {
  heading: string;
  helper: string;
} {
  if (reason.kind === 'provider_sign_in')
    return {
      heading: 'Paused for Codex login.',
      helper: PIPELINE_RESUME_HELPER,
    };
  if (reason.kind === 'app_shutdown')
    return {
      heading: 'Application stopped.',
      helper: PIPELINE_RESUME_HELPER,
    };
  if (reason.kind === 'owner_lost')
    return {
      heading: 'Paused when the connection to this run was lost.',
      helper: PIPELINE_RESUME_HELPER,
    };
  if (reason.kind === 'host_rollover')
    return {
      heading: 'Paused while the machine running it was replaced.',
      helper: PIPELINE_RESUME_HELPER,
    };
  if (reason.kind === 'core_lost')
    return {
      heading: 'Paused when the background service stopped',
      helper: PIPELINE_RESUME_HELPER,
    };
  const provider = providerLabel(reason);
  if (ranOutOfAiCredits(reason))
    return {
      heading: 'Out of credits.',
      helper: 'Buy credits or choose another model, then resume this run.',
    };
  if (ranOutOfNativeCredits(reason))
    return {
      heading: `${provider} credits ran out.`,
      helper: `Add credits to your ${provider} account or switch accounts, then resume this run.`,
    };
  if (reason.code === 'credits_depleted')
    return {
      heading: 'Credits ran out.',
      helper: 'Add credits or choose another model, then resume this run.',
    };
  if (reason.kind === 'provider_authentication_required') {
    return {
      heading: `${provider} authentication is required.`,
      helper: `Log in to ${provider}, then resume this run.`,
    };
  }
  if (reason.kind === 'provider_usage_limit') {
    return {
      heading: `${provider} usage limit reached.`,
      helper: reason.resets_at
        ? `Usage is expected to reset around ${formatPipelineReasonResetTime(reason.resets_at)}.`
        : 'Resume after switching accounts or when usage resets.',
    };
  }
  if (reason.code === 'model_capacity') {
    return {
      heading: `The selected ${provider} model is at capacity.`,
      helper:
        'Try resuming this run later. Start over with a different model if the capacity issue continues.',
    };
  }
  if (reason.code === 'server_overloaded') {
    return {
      heading: `${provider} is temporarily overloaded.`,
      helper: 'Try resuming this run later.',
    };
  }
  if (
    reason.code === 'connection_failed' ||
    reason.code === 'stream_disconnected'
  ) {
    return {
      heading: `${provider} is temporarily unavailable.`,
      helper: `The connection to ${provider} was interrupted.`,
    };
  }
  if (reason.kind === 'provider_temporarily_unavailable') {
    return {
      heading: `${provider} is temporarily unavailable.`,
      helper: 'Try resuming this run later.',
    };
  }
  if (reason.kind === 'input_required') {
    return {
      heading: 'Input is required.',
      helper: 'Provide the requested input.',
    };
  }
  return {
    heading: 'This run was paused by a workflow action.',
    helper: 'Resume when you are ready to continue.',
  };
}

export function groupPipelineStatusReasons(
  reasons: readonly PipelineStatusReason[] | undefined,
): PipelineStatusReasonGroup[] {
  const grouped = new Map<string, PipelineStatusReason[]>();
  for (const reason of reasons ?? []) {
    const scope =
      reason.code === 'credits_depleted'
        ? `:${reason.account_scope ?? 'unknown'}`
        : '';
    const key = `${reason.kind}:${reason.provider ?? 'pipeline'}:${reason.code}${scope}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.push(reason);
    } else {
      grouped.set(key, [reason]);
    }
  }
  return Array.from(grouped.entries()).map(([key, entries]) => ({
    key,
    reasons: entries,
    ...pipelineStatusReasonCopy(entries[0]),
  }));
}

export function selectProviderStatusReasonIds(
  reasons: readonly PipelineStatusReason[],
  provider: 'claude' | 'codex',
  kind?: PipelineStatusReason['kind'],
): string[] {
  return reasons
    .filter(
      (reason) =>
        reason.provider === provider && (!kind || reason.kind === kind),
    )
    .map((reason) => reason.id);
}

export function compactPipelineStatusReasonLabel(
  reasons: readonly PipelineStatusReason[] | undefined,
): string {
  const groups = groupPipelineStatusReasons(reasons);
  if (groups.length === 0) return 'Paused';
  if (groups.length !== 1) return `Paused · ${groups.length} issues`;
  const reason = groups[0].reasons[0];
  const provider = providerLabel(reason);
  if (reason.kind === 'provider_sign_in') return 'Paused for login';
  if (reason.kind === 'app_shutdown') return 'Application stopped';
  if (reason.kind === 'owner_lost') return 'Connection lost';
  if (reason.kind === 'host_rollover') return 'Machine replaced';
  if (reason.kind === 'core_lost') return 'Background service stopped';
  if (reason.kind === 'input_required') return 'Needs input';
  if (ranOutOfAiCredits(reason)) return 'Out of credits';
  if (ranOutOfNativeCredits(reason)) return `${provider} credits ran out`;
  if (reason.code === 'credits_depleted') return 'Credits ran out';
  if (reason.kind === 'provider_usage_limit') return `${provider} usage limit`;
  if (reason.kind === 'provider_authentication_required') {
    return `${provider} login required`;
  }
  if (reason.code === 'model_capacity') return `${provider} at capacity`;
  if (reason.kind === 'provider_temporarily_unavailable') {
    return `${provider} unavailable`;
  }
  return 'Paused';
}
