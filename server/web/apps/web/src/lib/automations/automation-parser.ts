import { createHash } from 'crypto';
import { serializedByteLength } from '@canopy/protocol/agents';
import {
  MAX_SHARED_AUTOMATION_BYTES,
  SHARED_AUTOMATION_READER_VERSION,
  SHARED_AUTOMATION_READER_VERSION_HEADER,
  automationForReader,
  canonicalizeSharedAutomationPrompt,
  sharedAutomationPromptSpansError,
  validateSharedAutomationDocument,
  type SharedAutomationAction,
  type SharedAutomationActionType,
  type SharedAutomationDocument,
  type SharedAutomationModelConfig,
  type SharedAutomationPipelineDependency,
  type SharedAutomationPipelineRef,
  type SharedAutomationTrigger,
  type SharedAutomationTriggerKind,
} from '@canopy/protocol/automations';
import {
  normalizePinnedShareablePluginRef,
  normalizeShareablePluginRef,
  type PinnedShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { ConfiguredPromptReference } from '@canopy/protocol/configured-prompt-references';

export interface ParsedSharedAutomation {
  automation: SharedAutomationDocument;
  contentHash: string;
  triggerKind: SharedAutomationTriggerKind;
  actionType: SharedAutomationActionType;
}

export class AutomationParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AutomationParseError';
  }
}

// The canonicalizers below rebuild every nested object literal in a fixed
// field order (the automation document nests unions, unlike the flat Agent
// document), so `JSON.stringify` over the result is deterministic regardless
// of the key order the caller serialized. The protocol validator has already
// rejected unknown fields, sorted `inputKeys`, and normalized plugin refs;
// normalization is repeated here so the hash never depends on the validator's
// internals.

function canonicalizeTrigger(
  trigger: SharedAutomationTrigger,
): SharedAutomationTrigger {
  if (trigger.kind === 'cron') {
    return {
      kind: 'cron',
      expression: trigger.expression.trim(),
      timezone: 'local',
    };
  }
  return { kind: 'one_time', runAt: trigger.runAt, timezone: 'local' };
}

function canonicalizeModelConfig(
  modelConfig: SharedAutomationModelConfig | undefined,
): SharedAutomationModelConfig | undefined {
  if (modelConfig === undefined) {
    return undefined;
  }
  const result: SharedAutomationModelConfig = {};
  if (modelConfig.model !== undefined) {
    result.model = modelConfig.model;
  }
  if (modelConfig.agent !== undefined) {
    result.agent = {
      remoteId: modelConfig.agent.remoteId,
      contentHash: modelConfig.agent.contentHash,
    };
  }
  if (modelConfig.thinkingLevel !== undefined) {
    result.thinkingLevel = modelConfig.thinkingLevel;
  }
  if (modelConfig.speed !== undefined) {
    result.speed = modelConfig.speed;
  }
  if (modelConfig.fastMode !== undefined) {
    result.fastMode = modelConfig.fastMode;
  }
  return result;
}

function canonicalizePromptReferences(
  references: ConfiguredPromptReference[] | undefined,
): ConfiguredPromptReference[] | undefined {
  return references?.map((reference) => {
    if (reference.kind === 'file') {
      return {
        kind: 'file',
        textStart: reference.textStart,
        displayText: reference.displayText,
        root:
          reference.root.kind === 'repo'
            ? { kind: 'repo', repoId: reference.root.repoId }
            : { kind: 'workspace' },
        relativePath: reference.relativePath,
      };
    }
    return {
      kind: 'plugin',
      textStart: reference.textStart,
      displayText: reference.displayText,
      plugin:
        reference.plugin.kind === 'portable'
          ? {
              kind: 'portable',
              ref: normalizeShareablePluginRef(reference.plugin.ref),
            }
          : {
              kind: 'installed',
              marketplaceId: reference.plugin.marketplaceId,
              pluginName: reference.plugin.pluginName,
            },
    };
  });
}

/**
 * Rebuilds `pipelineDependencies` against the canonical prompt. Spans are
 * validated after the prompt is canonicalized and rejected on any mismatch;
 * offsets are never shifted to fit.
 */
function canonicalizePipelineDependencies(
  prompt: string,
  dependencies: SharedAutomationPipelineDependency[] | undefined,
): SharedAutomationPipelineDependency[] | undefined {
  if (dependencies === undefined) {
    return undefined;
  }
  const canonical = dependencies.map((dependency) => ({
    key: dependency.key,
    pipeline: canonicalizePipelineRef(dependency.pipeline),
    promptSpans: dependency.promptSpans.map((span) => ({
      textStart: span.textStart,
      text: span.text,
    })),
  }));
  const spansError = sharedAutomationPromptSpansError(prompt, canonical);
  if (spansError) {
    throw new AutomationParseError(spansError);
  }
  return canonical;
}

/**
 * CAN-10044 rule A1: a publication keeps each valid GitHub pin; every other
 * parse rebuilds refs unpinned, as before.
 */
function canonicalPlugins(
  plugins: readonly PinnedShareablePluginRef[],
  keepPluginPins: boolean,
): PinnedShareablePluginRef[] {
  return plugins.map((plugin) =>
    keepPluginPins
      ? normalizePinnedShareablePluginRef(plugin)
      : normalizeShareablePluginRef(plugin),
  );
}

function canonicalizeAction(
  action: SharedAutomationAction,
  keepPluginPins: boolean,
): SharedAutomationAction {
  switch (action.type) {
    case 'app_advisor_prompt': {
      const modelConfig = canonicalizeModelConfig(action.modelConfig);
      const promptReferences = canonicalizePromptReferences(
        action.promptReferences,
      );
      const prompt = canonicalizeSharedAutomationPrompt(action.prompt);
      const pipelineDependencies = canonicalizePipelineDependencies(
        prompt,
        action.pipelineDependencies,
      );
      return {
        type: 'app_advisor_prompt',
        prompt,
        ...(promptReferences !== undefined ? { promptReferences } : {}),
        ...(pipelineDependencies !== undefined ? { pipelineDependencies } : {}),
        ...(modelConfig !== undefined ? { modelConfig } : {}),
        plugins: canonicalPlugins(action.plugins, keepPluginPins),
      };
    }
    case 'standalone_prompt': {
      const modelConfig = canonicalizeModelConfig(action.modelConfig);
      const promptReferences = canonicalizePromptReferences(
        action.promptReferences,
      );
      const prompt = canonicalizeSharedAutomationPrompt(action.prompt);
      const pipelineDependencies = canonicalizePipelineDependencies(
        prompt,
        action.pipelineDependencies,
      );
      return {
        type: 'standalone_prompt',
        target: { kind: 'cowork' },
        prompt,
        ...(promptReferences !== undefined ? { promptReferences } : {}),
        ...(pipelineDependencies !== undefined ? { pipelineDependencies } : {}),
        ...(modelConfig !== undefined ? { modelConfig } : {}),
        plugins: canonicalPlugins(action.plugins, keepPluginPins),
      };
    }
    case 'worktree_prompt': {
      const modelConfig = canonicalizeModelConfig(action.modelConfig);
      const promptReferences = canonicalizePromptReferences(
        action.promptReferences,
      );
      const prompt = canonicalizeSharedAutomationPrompt(action.prompt);
      const pipelineDependencies = canonicalizePipelineDependencies(
        prompt,
        action.pipelineDependencies,
      );
      return {
        type: 'worktree_prompt',
        target: { kind: 'workspace' },
        ...(action.existingBranch !== undefined
          ? { existingBranch: action.existingBranch }
          : {}),
        prompt,
        ...(promptReferences !== undefined ? { promptReferences } : {}),
        ...(pipelineDependencies !== undefined ? { pipelineDependencies } : {}),
        ...(modelConfig !== undefined ? { modelConfig } : {}),
        plugins: canonicalPlugins(action.plugins, keepPluginPins),
        ...(action.planMode !== undefined ? { planMode: action.planMode } : {}),
        ...(action.interfaceMode !== undefined
          ? { interfaceMode: action.interfaceMode }
          : {}),
      };
    }
    case 'worktree_pipeline':
      return {
        type: 'worktree_pipeline',
        // Validated destination kind; v1 to v3 documents carry `workspace`,
        // so their canonical form and hash are unchanged.
        target: { kind: action.target.kind },
        pipeline: canonicalizePipelineRef(action.pipeline),
        inputKeys: [...action.inputKeys].sort(),
      };
  }
}

function canonicalizePipelineRef(
  pipeline: SharedAutomationPipelineRef,
): SharedAutomationPipelineRef {
  switch (pipeline.source) {
    case 'bundled':
      return {
        source: 'bundled',
        pipelineId: pipeline.pipelineId,
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
      };
    case 'packaged':
      return {
        source: 'packaged',
        key: pipeline.key,
        pipelineContentHash: pipeline.pipelineContentHash,
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
      };
    case 'inline':
      return {
        source: 'inline',
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
        rawPipeline: pipeline.rawPipeline,
        pipelineContentHash: pipeline.pipelineContentHash,
        ...(pipeline.origin !== undefined
          ? {
              origin: {
                remoteId: pipeline.origin.remoteId,
                installPin: {
                  pipelineContentHash:
                    pipeline.origin.installPin.pipelineContentHash,
                  distributionMode: pipeline.origin.installPin.distributionMode,
                  ...(pipeline.origin.installPin.packageDigest !== undefined
                    ? {
                        packageDigest: pipeline.origin.installPin.packageDigest,
                      }
                    : {}),
                },
              },
            }
          : {}),
      };
    case 'shared':
      return {
        source: 'shared',
        remoteId: pipeline.remoteId,
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
        ...(pipeline.contentHash !== undefined
          ? { contentHash: pipeline.contentHash }
          : {}),
        ...(pipeline.installPin !== undefined
          ? {
              installPin: {
                pipelineContentHash: pipeline.installPin.pipelineContentHash,
                distributionMode: pipeline.installPin.distributionMode,
                ...(pipeline.installPin.packageDigest !== undefined
                  ? { packageDigest: pipeline.installPin.packageDigest }
                  : {}),
              },
            }
          : {}),
      };
    case 'curated':
      return {
        source: 'curated',
        curatedKey: pipeline.curatedKey,
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
      };
    case 'unresolved':
      return {
        source: 'unresolved',
        ...(pipeline.name !== undefined ? { name: pipeline.name } : {}),
      };
  }
}

function canonicalizeAutomation(
  automation: SharedAutomationDocument,
  keepPluginPins: boolean,
): SharedAutomationDocument {
  return {
    version: automation.version,
    name: automation.name.trim(),
    description: automation.description,
    trigger: canonicalizeTrigger(automation.trigger),
    action: canonicalizeAction(automation.action, keepPluginPins),
    ...(automation.targetRequirement !== undefined
      ? {
          targetRequirement: {
            contexts: [...automation.targetRequirement.contexts],
          },
        }
      : {}),
    ...(automation.capabilityPackage !== undefined
      ? {
          capabilityPackage: {
            version: 1,
            digest: automation.capabilityPackage.digest,
          },
        }
      : {}),
    hasRunCondition: automation.hasRunCondition,
    ...(automation.runCondition !== undefined
      ? { runCondition: { command: automation.runCondition.command } }
      : {}),
  };
}

/**
 * The shared automation reader version a request reads (CAN-10044): a plain
 * decimal of at least 1, capped at this build's version. Anything else is 1,
 * a reader that doesn't read plugin pins.
 */
export function automationReaderVersion(request: Request): number {
  const value = request.headers.get(SHARED_AUTOMATION_READER_VERSION_HEADER);
  if (value === null || !/^[1-9][0-9]{0,8}$/.test(value)) return 1;
  return Math.min(Number(value), SHARED_AUTOMATION_READER_VERSION);
}

/**
 * CAN-10044 rule A2: the hash never covers plugin pins, so every reader,
 * old or new, compares one hash, and an unpinned document hashes as before.
 */
export function hashSharedAutomation(
  automation: SharedAutomationDocument,
): string {
  return createHash('sha256')
    .update(JSON.stringify(automationForReader(automation, 1)))
    .digest('hex');
}

/**
 * Parse a shared automation. `keepPluginPins` (CAN-10044 rule A1) is for a
 * publication through the REST routes and for a pin-reading (reader 2) read
 * only; every other parse drops pins exactly as before.
 */
export function parseSharedAutomation(
  value: unknown,
  options: { readonly keepPluginPins?: boolean } = {},
): ParsedSharedAutomation {
  const keepPluginPins = options.keepPluginPins === true;
  const result = validateSharedAutomationDocument(value, { keepPluginPins });
  if (!result.ok) {
    throw new AutomationParseError(result.error);
  }
  const automation = canonicalizeAutomation(result.document, keepPluginPins);
  // The cap measures what every reader stores and hashes, without pins.
  if (
    serializedByteLength(automationForReader(automation, 1)) >
    MAX_SHARED_AUTOMATION_BYTES
  ) {
    throw new AutomationParseError(
      `Shared workflow document exceeds ${String(MAX_SHARED_AUTOMATION_BYTES)} bytes.`,
    );
  }
  return {
    automation,
    contentHash: hashSharedAutomation(automation),
    triggerKind: automation.trigger.kind,
    actionType: automation.action.type,
  };
}
