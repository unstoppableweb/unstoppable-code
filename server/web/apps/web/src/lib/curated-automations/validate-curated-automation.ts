import { createHash } from 'node:crypto';
import { serializedByteLength } from '@canopy/protocol/agents';
import type {
  CuratedAutomationPipelineSource,
  AutomationCatalogIssue,
} from '@canopy/protocol/automation-catalog';
import type {
  SharedAutomationDocument,
  SharedAutomationAction,
} from '@canopy/protocol/automations';
import type { PipelinePackageManifestV1 } from '@canopy/protocol/pipelines';
import {
  PipelineCatalogValidationError,
  validateCuratedPipeline,
} from '@canopy/pipeline-interop';
import {
  AutomationParseError,
  hashSharedAutomation,
  parseSharedAutomation,
  type ParsedSharedAutomation,
} from '@/lib/automations/automation-parser';
import { prisma } from '@/lib/prisma';

export class CuratedAutomationValidationError extends Error {
  constructor(public readonly issues: AutomationCatalogIssue[]) {
    super(issues[0]?.message ?? 'Curated automation validation failed');
    this.name = 'CuratedAutomationValidationError';
  }
}

export interface CuratedPipelineIdentity {
  id: number;
  key: string;
}

export interface ValidateCuratedAutomationOptions {
  packageDigest?: string;
  packageManifest?: PipelinePackageManifestV1;
  findCuratedPipeline?: (
    key: string,
  ) => Promise<CuratedPipelineIdentity | null>;
}

export interface ValidatedCuratedAutomation {
  automation: SharedAutomationDocument;
  name: string;
  shortDescription: string;
  icon: string;
  triggerKind: 'cron';
  cronExpression: string;
  actionType: SharedAutomationAction['type'];
  pipelineSource: CuratedAutomationPipelineSource | null;
  referencedCuratedPipelineId: number | null;
  pluginCount: number;
  contentHash: string;
  contentSizeBytes: number;
}

function fail(path: string, code: string, message: string): never {
  throw new CuratedAutomationValidationError([{ path, code, message }]);
}

function promptPluginCount(action: SharedAutomationAction): number {
  return action.type === 'worktree_pipeline' ? 0 : action.plugins.length;
}

function rejectRepoRootedReferences(action: SharedAutomationAction): void {
  if (action.type === 'worktree_pipeline') return;
  const index = action.promptReferences?.findIndex(
    (reference) => reference.kind === 'file' && reference.root.kind === 'repo',
  );
  if (index !== undefined && index >= 0) {
    fail(
      `automation.action.promptReferences.${String(index)}.root`,
      'repo_root_not_portable',
      'Curated automations cannot contain repository-rooted file references',
    );
  }
}

/**
 * Curated automations do not carry packaged pipelines yet: nothing pins a
 * `packaged` ref to a catalog package's `automation_pipeline` resource, and
 * shared pipelines are not readable by every catalog visitor.
 */
function rejectNonCuratablePipelineDependencies(
  action: SharedAutomationAction,
): void {
  if (action.type === 'worktree_pipeline') return;
  const index = action.pipelineDependencies?.findIndex(
    (dependency) =>
      dependency.pipeline.source === 'packaged' ||
      dependency.pipeline.source === 'shared',
  );
  if (index !== undefined && index >= 0) {
    fail(
      `automation.action.pipelineDependencies.${String(index)}.pipeline.source`,
      'non_curatable_pipeline_reference',
      'Curated automations cannot depend on packaged or shared pipelines',
    );
  }
}

function validatePackagePin(
  automation: SharedAutomationDocument,
  options: ValidateCuratedAutomationOptions,
): void {
  const digest = automation.capabilityPackage?.digest;
  if (digest === undefined && options.packageDigest !== undefined) {
    fail(
      'packageDigest',
      'unexpected_package',
      'A package requires a digest in the Automation document',
    );
  }
  if (digest !== undefined && options.packageDigest === undefined) {
    fail(
      'automation.capabilityPackage.digest',
      'package_not_resolved',
      'The Automation package digest must resolve to a catalog package',
    );
  }
  if (digest !== undefined && digest !== options.packageDigest) {
    fail(
      'packageDigest',
      'package_digest_mismatch',
      'The package digest must match the Automation document',
    );
  }
}

export async function validateCuratedAutomation(
  value: unknown,
  options: ValidateCuratedAutomationOptions = {},
): Promise<ValidatedCuratedAutomation> {
  let parsed: ParsedSharedAutomation;
  try {
    parsed = parseSharedAutomation(value);
  } catch (error) {
    if (error instanceof AutomationParseError) {
      fail('automation', 'invalid_automation', error.message);
    }
    throw error;
  }
  const automation = parsed.automation;
  if (automation.trigger.kind !== 'cron') {
    fail(
      'automation.trigger.kind',
      'one_time_not_curatable',
      'Curated automations must use a recurring cron trigger',
    );
  }
  if (automation.runCondition !== undefined) {
    fail(
      'automation.runCondition',
      'run_condition_not_curatable',
      'Curated automations cannot include a run-condition command',
    );
  }
  rejectRepoRootedReferences(automation.action);
  rejectNonCuratablePipelineDependencies(automation.action);
  validatePackagePin(automation, options);

  let pipelineSource: CuratedAutomationPipelineSource | null = null;
  let referencedCuratedPipelineId: number | null = null;
  if (automation.action.type === 'worktree_pipeline') {
    const pipeline = automation.action.pipeline;
    if (pipeline.source === 'shared' || pipeline.source === 'unresolved') {
      fail(
        'automation.action.pipeline.source',
        'non_curatable_pipeline_reference',
        'Curated automations cannot use shared or unresolved pipeline references',
      );
    }
    if (pipeline.source === 'packaged') {
      fail(
        'automation.action.pipeline.source',
        'non_curatable_pipeline_reference',
        'Curated automations cannot use packaged pipeline references',
      );
    }
    pipelineSource = pipeline.source;
    if (pipeline.source === 'inline') {
      const contentHash = createHash('sha256')
        .update(pipeline.rawPipeline, 'utf8')
        .digest('hex');
      if (contentHash !== pipeline.pipelineContentHash) {
        fail(
          'automation.action.pipeline.pipelineContentHash',
          'pipeline_hash_mismatch',
          'Inline pipeline content does not match its hash',
        );
      }
      try {
        validateCuratedPipeline(pipeline.rawPipeline, {
          ...(options.packageManifest
            ? { packageManifest: options.packageManifest }
            : {}),
        });
      } catch (error) {
        if (error instanceof PipelineCatalogValidationError) {
          throw new CuratedAutomationValidationError(
            error.issues.map((issue) => ({
              path: `automation.action.pipeline.${issue.path}`,
              code: issue.code,
              message: issue.message,
            })),
          );
        }
        throw error;
      }
    }
    if (pipeline.source === 'curated') {
      const findCuratedPipeline =
        options.findCuratedPipeline ??
        (async (key: string): Promise<CuratedPipelineIdentity | null> =>
          prisma.curatedPipeline.findUnique({
            where: { key },
            select: { id: true, key: true },
          }));
      const row = await findCuratedPipeline(pipeline.curatedKey);
      if (!row) {
        fail(
          'automation.action.pipeline.curatedKey',
          'unknown_curated_pipeline',
          'Referenced curated pipeline does not exist',
        );
      }
      referencedCuratedPipelineId = row.id;
    }
  }

  return {
    automation,
    name: automation.name,
    shortDescription: automation.description.trim().slice(0, 256),
    icon: '',
    triggerKind: 'cron',
    cronExpression: automation.trigger.expression,
    actionType: automation.action.type,
    pipelineSource,
    referencedCuratedPipelineId,
    pluginCount: promptPluginCount(automation.action),
    contentHash: hashSharedAutomation(automation),
    contentSizeBytes: serializedByteLength(automation),
  };
}
