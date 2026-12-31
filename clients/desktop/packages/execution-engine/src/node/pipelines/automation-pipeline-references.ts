import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type {
  PipelinePackageAnalysisBlocker,
  PipelinePackagePromptSpan,
  PipelinePackageReferenceDismissal,
} from '@canopy/protocol/pipelines';
import {
  extractPipelineReferenceTokens,
  type PipelineReferenceToken,
} from '../../lib/invocation-tokens';

export const AUTOMATION_ACTION_PIPELINE_KEY = 'action';

export type AutomationPipelineSource = 'user' | 'project';

export interface AutomationPipelineInventoryEntry {
  key: string;
  pipelineId: string;
  name: string;
  source: AutomationPipelineSource;
  path: string;
  hasInstalledPackage: boolean;
}

export interface AutomationPipelineRequest {
  pipelineId: string;
  source: AutomationPipelineSource;
}

export interface ResolvedAutomationPipeline extends AutomationPipelineInventoryEntry {
  required: boolean;
  selected: boolean;
  promptSpans: PipelinePackagePromptSpan[];
}

export type AutomationPipelineReferenceBlocker = Omit<
  PipelinePackageAnalysisBlocker,
  'occurrences'
>;

export interface AutomationPipelineReferenceResolution {
  pipelines: ResolvedAutomationPipeline[];
  blockers: PipelinePackageAnalysisBlocker[];
  dismissedReferences: PipelinePackageReferenceDismissal[];
}

export interface ResolveAutomationPipelineReferencesInput {
  promptText?: string;
  inventory: readonly AutomationPipelineInventoryEntry[];
  requests?: readonly AutomationPipelineRequest[];
  selections?: readonly string[];
  dismissedReferences?: readonly PipelinePackageReferenceDismissal[];
}

export interface AutomationPipelineReferenceLocation {
  jobId: string;
  stepId: string;
}

export function automationPipelineResourceId(pipelineKey: string): string {
  return `automation-pipeline-${pipelineKey}`;
}

export function fileAssetResourceId(
  pipelineKey: string,
  assetId: string,
): string {
  return `file-asset-${pipelineKey}-${assetId}`;
}

export function automationPipelineKey(input: {
  source: AutomationPipelineSource;
  pipelineId: string;
  path: string;
}): string {
  if (input.source === 'user') return input.pipelineId;
  const stem = path.basename(input.path, path.extname(input.path));
  const slug = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug
    ? `project-${slug}`
    : `project-${createHash('sha256').update(input.path).digest('hex').slice(0, 12)}`;
}

function pipelineIdentity(entry: {
  source: AutomationPipelineSource;
  pipelineId: string;
}): string {
  return `${entry.source}\0${entry.source === 'user' ? entry.pipelineId.toLowerCase() : entry.pipelineId}`;
}

export type PipelineReferenceDecision =
  | {
      kind: 'resolved';
      target: AutomationPipelineInventoryEntry;
      required: boolean;
    }
  | { kind: 'ambiguous'; candidates: AutomationPipelineInventoryEntry[] }
  | { kind: 'ignored'; dismissed: boolean };

export function classifyPipelineReference(
  token: PipelineReferenceToken,
  inventory: readonly AutomationPipelineInventoryEntry[],
  options: {
    requestedIdentities?: ReadonlySet<string>;
    dismissedReferences?: readonly PipelinePackageReferenceDismissal[];
  } = {},
): PipelineReferenceDecision {
  const matches = new Map<string, AutomationPipelineInventoryEntry>();
  for (const entry of inventory) {
    const matched =
      token.kind === 'uuid'
        ? entry.pipelineId.toLowerCase() === token.text.toLowerCase()
        : entry.name === token.text;
    if (matched) matches.set(pipelineIdentity(entry), entry);
  }
  const candidates = Array.from(matches.values());
  const [only] = candidates;
  if (candidates.length === 1 && only) {
    return { kind: 'resolved', target: only, required: token.kind === 'uuid' };
  }
  if (candidates.length === 0) return { kind: 'ignored', dismissed: false };
  if (
    candidates.some((candidate) =>
      options.requestedIdentities?.has(pipelineIdentity(candidate)),
    )
  ) {
    return { kind: 'ignored', dismissed: false };
  }
  if (
    options.dismissedReferences?.some(
      (dismissal) =>
        dismissal.kind === 'pipeline_reference' &&
        dismissal.token === token.text,
    )
  ) {
    return { kind: 'ignored', dismissed: true };
  }
  return { kind: 'ambiguous', candidates };
}

interface MutableResolvedPipeline {
  entry: AutomationPipelineInventoryEntry;
  required: boolean;
  promptSpans: PipelinePackagePromptSpan[];
}

export interface AutomationPipelineReferenceCollector {
  addPromptText(
    text: string,
    location?: AutomationPipelineReferenceLocation,
  ): void;
  finish(): {
    pipelines: ResolvedAutomationPipeline[];
    blockers: AutomationPipelineReferenceBlocker[];
    dismissedReferences: PipelinePackageReferenceDismissal[];
  };
}

export function createAutomationPipelineReferenceCollector(
  input: Omit<ResolveAutomationPipelineReferencesInput, 'promptText'>,
): AutomationPipelineReferenceCollector {
  const byIdentity = new Map<string, MutableResolvedPipeline>();
  const blockers: AutomationPipelineReferenceBlocker[] = [];
  const blockerKeys = new Set<string>();
  const pushBlocker = (blocker: AutomationPipelineReferenceBlocker): void => {
    const key = `${blocker.code}\0${blocker.subject ?? blocker.message}`;
    if (blockerKeys.has(key)) return;
    blockerKeys.add(key);
    blockers.push(blocker);
  };
  const matchedDismissals = new Map<
    string,
    PipelinePackageReferenceDismissal
  >();
  const requestedIdentities = new Set<string>();
  const add = (
    entry: AutomationPipelineInventoryEntry,
    required: boolean,
  ): MutableResolvedPipeline => {
    const identity = pipelineIdentity(entry);
    const existing = byIdentity.get(identity) ?? {
      entry,
      required: false,
      promptSpans: [],
    };
    existing.required ||= required;
    byIdentity.set(identity, existing);
    return existing;
  };
  for (const request of input.requests ?? []) {
    const identity = pipelineIdentity(request);
    const entry = input.inventory.find(
      (candidate) => pipelineIdentity(candidate) === identity,
    );
    if (!entry) {
      pushBlocker({
        code: 'MISSING_DEPENDENCY_SOURCE',
        subject: request.pipelineId,
        message: `A ${request.source} pipeline this schedule depends on (${request.pipelineId}) no longer exists. Remove it from the schedule's pipelines or restore it.`,
      });
      continue;
    }
    requestedIdentities.add(identity);
    add(entry, true);
  }
  const names = Array.from(new Set(input.inventory.map(({ name }) => name)));
  return {
    addPromptText(text, location): void {
      for (const token of extractPipelineReferenceTokens(text, names)) {
        const decision = classifyPipelineReference(token, input.inventory, {
          requestedIdentities,
          dismissedReferences: input.dismissedReferences,
        });
        if (decision.kind === 'ignored') {
          if (decision.dismissed) {
            matchedDismissals.set(token.text, {
              kind: 'pipeline_reference',
              token: token.text,
            });
          }
          continue;
        }
        if (decision.kind === 'ambiguous') {
          pushBlocker({
            code: 'AMBIGUOUS_PIPELINE_REFERENCE',
            subject: token.text,
            origin: 'direct',
            message: `The prompt mentions "${token.text}", which matches ${decision.candidates.length} pipelines. Add the one it means to the schedule's pipelines, or dismiss this to share without them.`,
            ...location,
            referenceDismissal: {
              kind: 'pipeline_reference',
              token: token.text,
            },
          });
          continue;
        }
        const resolved = add(decision.target, decision.required);
        if (token.kind === 'uuid') {
          resolved.promptSpans.push({
            textStart: token.start,
            text: token.text,
          });
        }
      }
    },
    finish(): ReturnType<AutomationPipelineReferenceCollector['finish']> {
      const selections = new Set(input.selections ?? []);
      const pipelines = Array.from(byIdentity.values())
        .map(
          ({ entry, required, promptSpans }): ResolvedAutomationPipeline => ({
            ...entry,
            required,
            selected: required || selections.has(entry.key),
            promptSpans: [...promptSpans].sort(
              (left, right) => left.textStart - right.textStart,
            ),
          }),
        )
        .sort((left, right) =>
          left.key < right.key ? -1 : left.key > right.key ? 1 : 0,
        );
      for (const pipeline of pipelines) {
        if (!pipeline.selected) continue;
        const sharingKey = input.inventory.filter(
          (entry) =>
            entry.key === pipeline.key &&
            pipelineIdentity(entry) !== pipelineIdentity(pipeline),
        );
        if (sharingKey.length > 0) {
          pushBlocker({
            code: 'DUPLICATE_PIPELINE_KEY',
            subject: pipeline.key,
            message: `"${pipeline.name}" and ${sharingKey
              .map(({ name }) => `"${name}"`)
              .join(
                ', ',
              )} would travel under the same key, ${pipeline.key}. Rename one of the pipeline files.`,
          });
        }
        if (pipeline.hasInstalledPackage) {
          pushBlocker({
            code: 'DEPENDENCY_HAS_INSTALLED_PACKAGE',
            subject: pipeline.name,
            message: `"${pipeline.name}" was installed with its own included files, which can't be shared again from here. Share it from its original author, or remove it from this workflow.`,
          });
        }
      }
      return {
        pipelines,
        blockers,
        dismissedReferences: Array.from(matchedDismissals.values()),
      };
    },
  };
}

export function resolveAutomationPipelineReferences(
  input: ResolveAutomationPipelineReferencesInput,
  location?: AutomationPipelineReferenceLocation,
): AutomationPipelineReferenceResolution {
  const collector = createAutomationPipelineReferenceCollector(input);
  if (input.promptText) collector.addPromptText(input.promptText, location);
  const result = collector.finish();
  return {
    ...result,
    blockers: result.blockers.map((blocker) => ({
      ...blocker,
      occurrences:
        blocker.jobId && blocker.stepId
          ? [{ jobId: blocker.jobId, stepId: blocker.stepId }]
          : [],
    })),
  };
}
