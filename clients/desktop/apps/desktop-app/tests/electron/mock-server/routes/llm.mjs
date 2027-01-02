import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {
  DEFAULT_SCENARIO,
  FIXTURE_CREDENTIAL_LABELS,
  getScenario,
  keyFromApiKey,
  keyFromBearer,
  markerFromText,
  recordInferenceJournalEntry,
  recordRequest,
  recordScenarioActivity,
  recordStreamResponse,
  resolveStepAttempt,
  waitForBarrier,
} from '../control-plane.mjs';

const require = createRequire(import.meta.url);

const CONVERSATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'conversations',
);

let fileConversationsCache = null;

function loadYamlText(text) {
  const yaml = require('js-yaml');
  return yaml.load(text);
}

function parseConversationFile(filePath) {
  const text = readFileSync(filePath, 'utf8');
  const ext = extname(filePath).toLowerCase();
  if (ext === '.json') {
    return JSON.parse(text);
  }
  if (ext === '.yaml' || ext === '.yml') {
    return loadYamlText(text);
  }
  return undefined;
}

function loadFileConversations() {
  if (fileConversationsCache) {
    return fileConversationsCache;
  }
  const map = new Map();
  if (existsSync(CONVERSATIONS_DIR)) {
    for (const entry of readdirSync(CONVERSATIONS_DIR)) {
      const ext = extname(entry).toLowerCase();
      if (!['.json', '.yaml', '.yml'].includes(ext)) {
        continue;
      }
      try {
        const parsed = parseConversationFile(join(CONVERSATIONS_DIR, entry));
        if (parsed && typeof parsed.id === 'string') {
          map.set(parsed.id, parsed);
          map.set(`Canopy-${parsed.id}`, parsed);
        }
      } catch {}
    }
  }
  fileConversationsCache = map;
  return map;
}

function mockRequestTagFromText(text) {
  const matches = Array.from(
    text.matchAll(/\[Canopy-Mock-Request:([A-Za-z0-9_-]+)\]/g),
  );
  return matches.at(-1)?.[1];
}

const HELPER_FINGERPRINTS = [
  {
    id: 'branch-naming',
    matches: (text) =>
      /expert at generating concise git branch names/i.test(text) ||
      /<task_description>/i.test(text),
    step: {
      text: JSON.stringify({ branchName: 'canopy/mock-branch' }),
      stopReason: 'end_turn',
    },
  },
  {
    id: 'commit-message',
    matches: (text) =>
      /You generate git commit messages from the supplied diff/i.test(text),
    step: {
      text: JSON.stringify({
        message: {
          subject: 'chore: mock commit',
          body: 'Deterministic mock commit body.',
        },
      }),
      stopReason: 'end_turn',
    },
  },
  {
    id: 'pr-generation',
    matches: (text) =>
      /You generate GitHub pull request titles and bodies/i.test(text),
    step: {
      text: JSON.stringify({
        title: 'Mock PR',
        body: 'Deterministic mock pull request body.',
      }),
      stopReason: 'end_turn',
    },
  },
  {
    id: 'session-title',
    matches: (text) => /You are naming a coding session/i.test(text),
    step: { text: 'Mock session title', stopReason: 'end_turn' },
  },
  {
    id: 'topic-summary',
    matches: (text) =>
      /expert at providing concise topic summaries/i.test(text),
    step: { text: 'Mock topic summary', stopReason: 'end_turn' },
  },
  {
    id: 'local-memory-consolidation',
    matches: (text) =>
      /You consolidate a bounded local memory index/i.test(text),
    step: {
      text: JSON.stringify({
        memoryMd: '# Personal preferences\n\n- Mock consolidated memory.\n',
        topicFiles: [],
      }),
      stopReason: 'end_turn',
    },
  },
  {
    id: 'local-memory-chat-profile',
    matches: (text) =>
      /You summarize what a person's own chat titles reveal about them/i.test(
        text,
      ),
    step: { text: JSON.stringify({ facts: [] }), stopReason: 'end_turn' },
  },
  {
    id: 'archive-handoff-summary',
    matches: (text) =>
      /summarizing a chat conversation/i.test(text) ||
      /handoff summary/i.test(text),
    step: {
      text: '# Mock Summary\n\nDeterministic archival summary for UI automation.',
      stopReason: 'end_turn',
    },
  },
];

function matchHelperFingerprint(systemText) {
  if (!systemText) {
    return undefined;
  }
  for (const fingerprint of HELPER_FINGERPRINTS) {
    if (fingerprint.matches(systemText)) {
      return fingerprint;
    }
  }
  return undefined;
}

const DEFAULT_USAGE = {
  inputTokens: 1200,
  outputTokens: 24,
  cacheReadInputTokens: 800,
};

const DEFAULT_STEP = {
  text: 'Mock response from the Canopy UI-automation LLM surface.',
  stopReason: 'end_turn',
};

const MODEL_FALLBACK = 'canopy-mock-model';

const NO_BILLING_SOURCE_ERROR = {
  canopy_proxy: 'CANOPY_AI_CREDITS_PROXY',
  code: 'no_billing_source',
  message: 'AI Credits are unavailable for this request.',
};

export const DEFERRED_TOOLS_RESUME_MARKER =
  'Requested items now enabled, continue the interrupted request.';

function collectAnthropicUserText(body) {
  const parts = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message.role !== 'user') {
      continue;
    }
    parts.push(extractTextFromContent(message.content));
  }
  return parts.join('\n');
}

function collectAnthropicSystemText(body) {
  if (typeof body.system === 'string') {
    return body.system;
  }
  if (Array.isArray(body.system)) {
    return body.system.map((block) => block?.text ?? '').join('\n');
  }
  return '';
}

function countAnthropicAssistantTurns(body) {
  let count = 0;
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message.role === 'assistant') {
      count += 1;
    }
  }
  return count;
}

function collectAnthropicAssistantToolNames(body) {
  const names = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (block?.type === 'tool_use' && typeof block.name === 'string') {
        names.push(block.name);
      }
    }
  }
  return names;
}

function countAnthropicAssistantTurnsAfterResume(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  let lastResumeIndex = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (
      message.role === 'user' &&
      extractTextFromContent(message.content).includes(
        DEFERRED_TOOLS_RESUME_MARKER,
      )
    ) {
      lastResumeIndex = i;
    }
  }
  if (lastResumeIndex === -1) {
    return null;
  }
  let count = 0;
  for (let i = lastResumeIndex + 1; i < messages.length; i += 1) {
    if (messages[i].role === 'assistant') {
      count += 1;
    }
  }
  return count;
}

function countAnthropicAssistantTurnsAfterRequestTag(body, requestTag) {
  if (!requestTag) return null;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const marker = `[Canopy-Mock-Request:${requestTag}]`;
  let lastRequestIndex = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (
      message.role === 'user' &&
      extractTextFromContent(message.content).includes(marker)
    ) {
      lastRequestIndex = i;
    }
  }
  if (lastRequestIndex === -1) return null;
  let count = 0;
  for (let i = lastRequestIndex + 1; i < messages.length; i += 1) {
    if (messages[i].role === 'assistant') count += 1;
  }
  return count;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') {
          return block;
        }
        if (block && typeof block.text === 'string') {
          return block.text;
        }
        return '';
      })
      .join('\n');
  }
  return '';
}

function collectOpenAiUserText(body) {
  const parts = [];
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    const role = item.role ?? item.type;
    if (item?.type === 'agent_message') {
      const route = [item.author, item.recipient]
        .filter((value) => typeof value === 'string')
        .join('\n');
      const routeMarker = /(Canopy-C[A-Za-z0-9_-]+)/.exec(route)?.[1];
      if (routeMarker) {
        parts.push(`[${routeMarker}]`);
      } else {
        const encodedMarker = /(?:^|\/)canopy_(c[a-z0-9_]+)/i.exec(route)?.[1];
        if (encodedMarker) {
          parts.push(`[Canopy-${encodedMarker.toUpperCase()}]`);
        }
      }
    }
    if (role && role !== 'user' && role !== 'message') {
      continue;
    }
    if (typeof item.content === 'string') {
      parts.push(item.content);
    } else if (Array.isArray(item.content)) {
      for (const part of item.content) {
        if (typeof part === 'string') {
          parts.push(part);
        } else if (typeof part?.text === 'string') {
          parts.push(part.text);
        }
      }
    }
  }
  return parts.join('\n');
}

function collectOpenAiSystemText(body) {
  const parts = [];
  if (typeof body.instructions === 'string') {
    parts.push(body.instructions);
  }
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    const role = item.role ?? item.type;
    if (role === 'system' || role === 'developer') {
      if (typeof item.content === 'string') {
        parts.push(item.content);
      } else if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (typeof part?.text === 'string') {
            parts.push(part.text);
          }
        }
      }
    }
  }
  return parts.join('\n');
}

function countOpenAiAssistantTurns(body) {
  let count = 0;
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    const role = item.role ?? item.type;
    if (
      role === 'assistant' ||
      (item.type === 'message' && item.role === 'assistant') ||
      item.type === 'function_call' ||
      item.type === 'tool_search_call' ||
      item.type === 'output_text'
    ) {
      count += 1;
    }
  }
  return count;
}

function openAiToolName(item) {
  if (typeof item?.name !== 'string') return undefined;
  return typeof item.namespace === 'string'
    ? `${item.namespace.replace(/\.$/, '')}.${item.name}`
    : item.name;
}

function openAiToolNamespace(item) {
  if (typeof item?.namespace !== 'string') return undefined;
  return item.namespace.replace(/\.$/, '');
}

function collectOpenAiAssistantToolNames(body) {
  const names = [];
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
      const name = openAiToolName(item);
      if (name) names.push(name);
      continue;
    }
    if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (typeof call?.function?.name === 'string') {
          names.push(call.function.name);
        }
      }
    }
  }
  return names;
}

function collectOpenAiCompletedToolNames(body) {
  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  const pendingNamesByCallId = new Map();
  const recordCall = (callId, name) => {
    const pending = pendingNamesByCallId.get(callId) ?? [];
    pending.push(name);
    pendingNamesByCallId.set(callId, pending);
  };
  const completedNames = [];
  for (const item of items) {
    if (
      item?.type === 'function_call' &&
      typeof item.call_id === 'string' &&
      typeof item.name === 'string'
    ) {
      recordCall(item.call_id, openAiToolName(item));
      continue;
    }
    if (
      item?.type === 'custom_tool_call' &&
      typeof item.call_id === 'string' &&
      typeof item.name === 'string'
    ) {
      recordCall(item.call_id, openAiToolName(item));
      continue;
    }
    if (item?.role === 'assistant' && Array.isArray(item.tool_calls)) {
      for (const call of item.tool_calls) {
        if (
          typeof call?.id === 'string' &&
          typeof call?.function?.name === 'string'
        ) {
          recordCall(call.id, call.function.name);
        }
      }
      continue;
    }
    const callId =
      item?.type === 'function_call_output' ||
      item?.type === 'custom_tool_call_output'
        ? item.call_id
        : item?.role === 'tool'
          ? item.tool_call_id
          : undefined;
    if (typeof callId !== 'string') continue;
    const pending = pendingNamesByCallId.get(callId);
    const name = pending?.shift();
    if (name) completedNames.push(name);
    if (pending?.length === 0) pendingNamesByCallId.delete(callId);
  }
  return completedNames;
}

export function resolveCannedStep(options) {
  const {
    userText,
    systemText,
    assistantTurns,
    assistantToolNames,
    assistantTurnsAfterResume,
    assistantTurnsAfterRequestTag,
    scenario,
    conversationKey,
  } = options;

  const helper = matchHelperFingerprint(systemText);
  if (helper) {
    const scenarioStep = scenario?.llm?.helperStepsById?.[helper.id];
    const step =
      scenarioStep && typeof scenarioStep === 'object'
        ? scenarioStep
        : helper.step;
    return {
      step,
      usage: { ...DEFAULT_USAGE, ...(step.usage ?? {}) },
    };
  }

  const marker = markerFromText(userText) ?? conversationKey;
  if (marker) {
    const conversation = resolveConversation(marker, scenario);
    if (conversation && Array.isArray(conversation.steps)) {
      const forbiddenInstruction = conversation.forbiddenSystemText?.find(
        (text) => systemText.includes(text),
      );
      if (forbiddenInstruction) {
        return {
          step: {
            text: `Forbidden system instruction: ${forbiddenInstruction}`,
            stopReason: 'end_turn',
          },
          usage: { ...DEFAULT_USAGE },
          conversationId: marker,
        };
      }
      const missingInstruction = conversation.requiredSystemText?.find(
        (text) => !systemText.includes(text),
      );
      if (missingInstruction) {
        return {
          step: {
            text: `Missing required system instruction: ${missingInstruction}`,
            stopReason: 'end_turn',
          },
          usage: { ...DEFAULT_USAGE },
          conversationId: marker,
        };
      }
      const missingUserInstruction = conversation.requiredUserText?.find(
        (text) => !userText.includes(text),
      );
      if (missingUserInstruction) {
        return {
          step: {
            text: `Missing required user instruction: ${missingUserInstruction}`,
            stopReason: 'end_turn',
          },
          usage: { ...DEFAULT_USAGE },
          conversationId: marker,
        };
      }
      const requestTag = mockRequestTagFromText(userText);
      const taggedStep =
        requestTag &&
        conversation.stepsByRequestTag &&
        typeof conversation.stepsByRequestTag === 'object'
          ? conversation.stepsByRequestTag[requestTag]
          : undefined;
      if (Array.isArray(taggedStep)) {
        const index = Math.min(
          assistantTurnsAfterRequestTag ?? 0,
          taggedStep.length - 1,
        );
        const step = taggedStep[index] ?? DEFAULT_STEP;
        const usage = {
          ...DEFAULT_USAGE,
          ...(conversation.defaultUsage ?? {}),
          ...(step.usage ?? {}),
        };
        return { step, usage, conversationId: marker };
      }
      if (taggedStep && typeof taggedStep === 'object') {
        const usage = {
          ...DEFAULT_USAGE,
          ...(conversation.defaultUsage ?? {}),
          ...(taggedStep.usage ?? {}),
        };
        return { step: taggedStep, usage, conversationId: marker };
      }
      const isDeferredToolsReloadResume =
        userText.includes(DEFERRED_TOOLS_RESUME_MARKER) &&
        Array.isArray(conversation.resumeSteps);
      const steps = isDeferredToolsReloadResume
        ? conversation.resumeSteps
        : conversation.steps;
      const resumeToolNames = new Set(
        isDeferredToolsReloadResume
          ? steps.flatMap((step) =>
              Array.isArray(step.toolCalls)
                ? step.toolCalls.map((call) => call.name)
                : [],
            )
          : [],
      );
      const completedResumeToolCalls = Array.isArray(assistantToolNames)
        ? assistantToolNames.filter((name) => resumeToolNames.has(name)).length
        : null;
      const stepOffset = isDeferredToolsReloadResume
        ? completedResumeToolCalls && completedResumeToolCalls > 0
          ? completedResumeToolCalls
          : (assistantTurnsAfterResume ??
            completedResumeToolCalls ??
            Math.max(0, assistantTurns - conversation.steps.length))
        : assistantTurns;
      const index = Math.min(stepOffset, steps.length - 1);
      const step = steps[index] ?? DEFAULT_STEP;
      const usage = {
        ...DEFAULT_USAGE,
        ...(conversation.defaultUsage ?? {}),
        ...(step.usage ?? {}),
      };
      return { step, usage, conversationId: marker };
    }
  }

  return { step: DEFAULT_STEP, usage: { ...DEFAULT_USAGE } };
}

export const PROMPT_SCENARIO_KEY_PREFIX = 'prompt:';

function findPromptScenario(userText) {
  for (const rawLine of userText.split('\n').reverse()) {
    const line = rawLine.replace(/<\/?[A-Za-z_][\w-]*>/g, '').trim();
    if (!line) continue;
    const key = `${PROMPT_SCENARIO_KEY_PREFIX}${line}`;
    const scenario = getScenario(key);
    if (scenario?.llm || scenario?.strict === true) return { key, scenario };
  }
  return undefined;
}

function resolveScenarioForUserText(userText, fallbackKey) {
  const marker = markerFromText(userText);
  if (!marker) {
    const matched = findPromptScenario(userText);
    if (matched) {
      return {
        scenario: matched.scenario,
        conversationKey: matched.key,
        scenarioKey: matched.key,
      };
    }
    return {
      scenario: getScenario(fallbackKey),
      conversationKey: fallbackKey,
      scenarioKey: fallbackKey,
    };
  }
  return resolveScenarioForMarker(marker);
}

function resolveScenarioForMarker(marker) {
  if (!marker) {
    return { scenario: getScenario(undefined), scenarioKey: undefined };
  }
  const direct = getScenario(marker);
  if (direct?.llm || direct?.strict === true) {
    return { scenario: direct, scenarioKey: marker };
  }
  const bare = marker.replace(/^Canopy-/, '');
  const scenario = getScenario(bare);
  if (scenario?.llm || scenario?.strict === true) {
    return { scenario, scenarioKey: bare };
  }
  return {
    scenario: direct !== DEFAULT_SCENARIO ? direct : scenario,
    scenarioKey:
      direct !== DEFAULT_SCENARIO
        ? marker
        : scenario !== DEFAULT_SCENARIO
          ? bare
          : marker,
  };
}

function resolveOpenAiStepCursor(assistantTurns, completedToolNames, scenario) {
  const llm = scenario?.llm;
  if (
    llm?.openAiStepCursor === 'completed-scenario-tool-calls' &&
    Array.isArray(llm.steps)
  ) {
    const remainingCompletions = new Map();
    for (const name of completedToolNames) {
      remainingCompletions.set(name, (remainingCompletions.get(name) ?? 0) + 1);
    }

    let completedSteps = 0;
    for (const step of llm.steps) {
      const expectedNames = Array.isArray(step?.toolCalls)
        ? step.toolCalls
            .map((call) => openAiToolName(call))
            .filter((name) => typeof name === 'string')
        : [];
      if (expectedNames.length === 0) break;

      const requiredCompletions = new Map();
      for (const name of expectedNames) {
        requiredCompletions.set(name, (requiredCompletions.get(name) ?? 0) + 1);
      }
      if (
        [...requiredCompletions].some(
          ([name, count]) => (remainingCompletions.get(name) ?? 0) < count,
        )
      ) {
        break;
      }
      for (const [name, count] of requiredCompletions) {
        remainingCompletions.set(name, remainingCompletions.get(name) - count);
      }
      completedSteps += 1;
    }
    return completedSteps;
  }
  return assistantTurns;
}

function isStrictScenario(scenario) {
  return scenario?.strict === true || scenario?.llm?.strict === true;
}

function unmatchedStep() {
  return {
    error: {
      code: 'mock_unmatched',
      type: 'mock_unmatched',
      message: 'No mock LLM step matched the request.',
    },
    stopReason: 'end_turn',
  };
}

function resolveContextStep(step, usage, scenario, scenarioKey, context) {
  if (!context) {
    return { step, usage, attempt: undefined };
  }

  let selectedStep = step;
  let selectedUsage = usage;
  if (isStrictScenario(scenario) && selectedStep === DEFAULT_STEP) {
    selectedStep = unmatchedStep();
  }

  const resolution = resolveStepAttempt(scenarioKey, selectedStep);
  if (resolution?.step && typeof resolution.step === 'object') {
    selectedStep = resolution.step;
    if (selectedStep.usage && typeof selectedStep.usage === 'object') {
      selectedUsage = { ...selectedUsage, ...selectedStep.usage };
    }
  }
  return {
    step: selectedStep,
    usage: selectedUsage,
    attempt: resolution?.attempt,
  };
}

function toolDefinitionName(tool) {
  if (typeof tool?.name === 'string') return tool.name;
  if (typeof tool?.function?.name === 'string') return tool.function.name;
  return undefined;
}

function toolDefinitionNames(tool) {
  const name = toolDefinitionName(tool);
  const nested = Array.isArray(tool?.tools)
    ? tool.tools.flatMap(toolDefinitionNames)
    : [];
  return typeof name === 'string' ? [name, ...nested] : nested;
}

function currentRequestToolNames(body) {
  return currentRequestTools(body).flatMap(toolDefinitionNames);
}

function collectToolResultIds(body, protocol) {
  const ids = [];
  if (protocol === 'anthropic') {
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (!Array.isArray(message?.content)) continue;
      for (const block of message.content) {
        if (
          block?.type === 'tool_result' &&
          typeof block.tool_use_id === 'string'
        ) {
          ids.push(block.tool_use_id);
        }
      }
    }
    return ids;
  }

  const items = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const item of items) {
    const id =
      item?.type === 'function_call_output' ||
      item?.type === 'custom_tool_call_output'
        ? (item.call_id ?? item.id)
        : item?.type === 'tool_result'
          ? (item.tool_use_id ?? item.call_id ?? item.id)
          : item?.role === 'tool'
            ? item.tool_call_id
            : undefined;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

function observationRoute(route) {
  if (typeof route !== 'string') return undefined;
  if (
    route === '/responses' ||
    route === 'responses' ||
    route.endsWith('/v1/responses') ||
    route.endsWith('/responses/responses')
  ) {
    return '/v1/responses';
  }
  return route;
}

function fixtureCredentialLabelFor(context) {
  const scenario = getScenario(context.key);
  const label =
    scenario?.cloud?.credentialLabel ?? scenario?.gatewayCredential?.label;
  return FIXTURE_CREDENTIAL_LABELS.has(label) ? label : null;
}

function journalInferenceRequest(body, protocol, context, requestTag) {
  recordInferenceJournalEntry({
    transport: context.transport,
    route: observationRoute(context.route),
    model: typeof body.model === 'string' ? body.model : null,
    tag: requestTag,
    helper: matchHelperFingerprint(
      protocol === 'anthropic'
        ? collectAnthropicSystemText(body)
        : collectOpenAiSystemText(body),
    )?.id,
    fixtureCredentialLabel: fixtureCredentialLabelFor(context),
    brokerAuthenticated: context.broker === true,
  });
}

function recordLlmRequest(body, protocol, context, scenarioKey, metadata) {
  if (!context) return undefined;
  const fixtureCredentialLabel = fixtureCredentialLabelFor(context);
  journalInferenceRequest(body, protocol, context, metadata.requestTag);
  const observation = recordRequest(scenarioKey, {
    transport: context.transport,
    route: observationRoute(context.route),
    stepId: metadata.stepId,
    tag: metadata.requestTag,
    ...(getScenario(scenarioKey)?.llm?.captureBrokerAuthentication === true
      ? {
          fixtureCredentialLabel,
          brokerAuthenticated: context.broker === true,
        }
      : {}),
    attempt: metadata.attempt,
    model: typeof body.model === 'string' ? body.model : null,
    toolNames: currentRequestToolNames(body),
    toolResultIds: collectToolResultIds(body, protocol),
  });
  if (getScenario(scenarioKey)?.llm?.captureRequestBodies === true)
    observation.body = structuredClone(body);
  return observation;
}

function recordRequestTextObservers(
  scenarioKey,
  scenario,
  body,
  userText,
  systemText,
) {
  const requestText = `${systemText}\n${userText}\n${JSON.stringify(body)}`;
  const messages = Array.isArray(body.input)
    ? body.input
    : Array.isArray(body.messages)
      ? body.messages
      : [];
  for (const observer of scenario?.llm?.requestTextObservers ?? []) {
    if (
      observer &&
      typeof observer.key === 'string' &&
      observer.key.length > 0 &&
      typeof observer.text === 'string' &&
      observer.text.length > 0 &&
      (observer.requestTag === undefined ||
        observer.requestTag === mockRequestTagFromText(userText)) &&
      (observer.scope === 'tools'
        ? JSON.stringify(currentRequestTools(body))
        : typeof observer.lastMessageContaining === 'string'
          ? JSON.stringify(
              messages.findLast((message) =>
                JSON.stringify(message).includes(
                  observer.lastMessageContaining,
                ),
              ) ?? '',
            )
          : requestText
      ).includes(observer.text)
    ) {
      recordScenarioActivity(scenarioKey, `llmObserved:${observer.key}`);
    }
  }
}

export function resolveResponsesReply(body, context) {
  const userText = collectOpenAiUserText(body);
  const systemText = collectOpenAiSystemText(body);
  const assistantTurns = countOpenAiAssistantTurns(body);
  const assistantToolNames = collectOpenAiAssistantToolNames(body);
  const completedToolNames = collectOpenAiCompletedToolNames(body);
  const { scenario, conversationKey, scenarioKey } = resolveScenarioForUserText(
    userText,
    context?.key,
  );
  const resolved = resolveCannedStep({
    userText,
    systemText,
    conversationKey,
    assistantTurns: resolveOpenAiStepCursor(
      assistantTurns,
      completedToolNames,
      scenario,
    ),
    assistantToolNames,
    scenario,
  });
  const { step, usage, attempt } = resolveContextStep(
    resolved.step,
    resolved.usage,
    scenario,
    scenarioKey,
    context,
  );
  const requestTag = mockRequestTagFromText(userText);
  const observation = recordLlmRequest(body, 'openai', context, scenarioKey, {
    stepId: step.stepId,
    attempt,
    requestTag,
  });
  if (context) {
    recordRequestTextObservers(
      resolved.conversationId ?? scenarioKey,
      scenario,
      body,
      userText,
      systemText,
    );
  }
  const model = typeof body.model === 'string' ? body.model : undefined;
  const reply = {
    step: materializeCannedStep(step, body),
    usage,
    model,
  };
  if (context) {
    reply.scenarioKey = scenarioKey;
    reply.observation = observation;
    reply.conversationId = resolved.conversationId;
  }
  return reply;
}

export function classifyResponsesStepError(step) {
  const error = step?.error;
  if (!error) {
    return null;
  }
  if (error.kind === 'disconnect' || error.kind === 'midstream') {
    return null;
  }
  if (error === 'no_billing_source' || error.type === 'no_billing_source') {
    return {
      code: NO_BILLING_SOURCE_ERROR.code,
      message: NO_BILLING_SOURCE_ERROR.message,
    };
  }
  if (typeof error.code === 'string' && error.code.length > 0) {
    return { code: error.code, message: error.message ?? 'Mock error.' };
  }
  if (error === 'usage_limit' || error.type === 'usage_limit') {
    return { code: 'usage_limit_exceeded', message: 'Usage limit reached.' };
  }
  if (error === 'rate_limit' || error.type === 'rate_limit') {
    return { code: 'rate_limit_exceeded', message: 'Rate limited.' };
  }
  return { code: 'server_error', message: error.message ?? 'Mock error.' };
}

function resolveConversation(marker, scenario) {
  const llm = scenario?.llm;
  if (llm && typeof llm === 'object') {
    if (Array.isArray(llm.steps)) {
      return llm;
    }
    if (llm.conversations && typeof llm.conversations === 'object') {
      const inline =
        llm.conversations[marker] ??
        llm.conversations[marker.replace(/^Canopy-/, '')];
      if (inline) {
        return inline;
      }
    }
  }
  return loadFileConversations().get(marker);
}

function findFirstDeferredSearchRef(value) {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findFirstDeferredSearchRef(item);
      if (found) return found;
    }
    return undefined;
  }
  if (Array.isArray(value.results)) {
    for (const result of value.results) {
      for (const match of Array.isArray(result?.matches)
        ? result.matches
        : []) {
        if (typeof match?.ref === 'string' && match.ref.trim()) {
          return match.ref;
        }
      }
    }
  }
  for (const candidate of Object.values(value)) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          const found = findFirstDeferredSearchRef(parsed);
          if (found) return found;
        } catch {}
      }
    } else if (candidate && typeof candidate === 'object') {
      const found = findFirstDeferredSearchRef(candidate);
      if (found) return found;
    }
  }
  return undefined;
}

const PLAN_MODE_PLAN_FILE_PATTERN =
  /(?:\bat:? |\()((?:[A-Za-z]:)?[\\/][^\n"'`<>()]*[\\/]plans[\\/][^\n"'`<>()\\/]+?\.md)/;

function findPlanModePlanFile(value) {
  if (typeof value === 'string') {
    return value.match(PLAN_MODE_PLAN_FILE_PATTERN)?.[1];
  }
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  for (const candidate of Object.values(value)) {
    const found = findPlanModePlanFile(candidate);
    if (found) return found;
  }
  return undefined;
}

function materializeCannedStep(step, body) {
  if (!Array.isArray(step?.toolCalls)) {
    return step;
  }
  let changed = false;
  const searchRef = findFirstDeferredSearchRef(body);
  const toolCalls = step.toolCalls.map((toolCall) => {
    if (toolCall?.writesPlanModePlanFile === true) {
      const planFile = findPlanModePlanFile(body);
      if (!planFile) return toolCall;
      changed = true;
      return { ...toolCall, input: { ...toolCall.input, file_path: planFile } };
    }
    if (toolCall?.loadDeferredToolsFromPreviousSearch !== true) {
      return toolCall;
    }
    changed = true;
    return {
      ...toolCall,
      input: {
        items: [
          ...(searchRef ? [{ ref: searchRef }] : []),
          ...(Array.isArray(toolCall.extraItems) ? toolCall.extraItems : []),
        ],
      },
    };
  });
  return changed ? { ...step, toolCalls } : step;
}

function scriptedToolUseId(toolCall, index, priorToolUses = 0) {
  if (typeof toolCall?.id === 'string' && toolCall.id.length > 0) {
    return toolCall.id;
  }
  return priorToolUses > 0
    ? `toolu_mock_${priorToolUses}_${index}`
    : `toolu_mock_${index}`;
}

function countPriorToolUses(body) {
  let count = 0;
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
      continue;
    }
    for (const block of message.content) {
      if (block?.type === 'tool_use') count += 1;
    }
  }
  return count;
}

function sseWrite(response, event, data) {
  if (event) {
    response.write(`event: ${event}\n`);
  }
  response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function chunkText(text, chunkChars) {
  const size = Math.max(1, chunkChars ?? 24);
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks.length > 0 ? chunks : [''];
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function waitAfterFirstText(step, scenarioKey) {
  return waitForBarrier(
    scenarioKey,
    step.waitAfterText,
    typeof step.barrierTimeoutMs === 'number' ? step.barrierTimeoutMs : 30_000,
  );
}

async function pacedTextDeltas(step, scenarioKey, writeDelta) {
  const chunks = chunkText(step.text, step.chunkChars);
  const totalMs =
    typeof step.streamMs === 'number' && step.streamMs > 0 ? step.streamMs : 0;
  const perChunkMs = totalMs > 0 ? totalMs / chunks.length : 0;
  for (const [index, chunk] of chunks.entries()) {
    writeDelta(chunk);
    if (index === 0 && step.waitAfterText !== undefined) {
      await waitAfterFirstText(step, scenarioKey);
    }
    if (perChunkMs > 0) {
      await delay(perChunkMs);
    }
  }
}

function startSseResponse(response) {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function jsonResponse(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

function mapStopReasonAnthropic(stopReason) {
  if (stopReason === 'tool_use') return 'tool_use';
  if (stopReason === 'max_tokens') return 'max_tokens';
  return 'end_turn';
}

async function renderAnthropicStream(
  response,
  step,
  usage,
  model,
  scenarioKey,
  priorToolUses = 0,
) {
  startSseResponse(response);
  const messageId = `msg_mock_${Date.now()}`;

  sseWrite(response, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: model ?? MODEL_FALLBACK,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: usage.inputTokens ?? 0,
        cache_read_input_tokens: usage.cacheReadInputTokens ?? 0,
        cache_creation_input_tokens: usage.cacheCreationInputTokens ?? 0,
        output_tokens: 1,
      },
    },
  });

  let blockIndex = 0;

  if (step.thinking) {
    sseWrite(response, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'thinking', thinking: '' },
    });
    for (const chunk of chunkText(step.thinking, step.chunkChars)) {
      sseWrite(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: chunk },
      });
    }
    sseWrite(response, 'content_block_stop', {
      type: 'content_block_stop',
      index: blockIndex,
    });
    blockIndex += 1;
  }

  if (step.text) {
    sseWrite(response, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: { type: 'text', text: '' },
    });
    const { waitAfterText, ...wholeText } = step;
    await pacedTextDeltas(wholeText, scenarioKey, (chunk) => {
      sseWrite(response, 'content_block_delta', {
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: chunk },
      });
    });
    sseWrite(response, 'content_block_stop', {
      type: 'content_block_stop',
      index: blockIndex,
    });
    blockIndex += 1;
    if (waitAfterText !== undefined) {
      await waitAfterFirstText(step, scenarioKey);
    }
  }

  for (const toolCall of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
    const toolId = scriptedToolUseId(toolCall, blockIndex, priorToolUses);
    sseWrite(response, 'content_block_start', {
      type: 'content_block_start',
      index: blockIndex,
      content_block: {
        type: 'tool_use',
        id: toolId,
        name: toolCall.name,
        input: {},
      },
    });
    const inputJson = JSON.stringify(toolCall.input ?? {});
    sseWrite(response, 'content_block_delta', {
      type: 'content_block_delta',
      index: blockIndex,
      delta: { type: 'input_json_delta', partial_json: inputJson },
    });
    sseWrite(response, 'content_block_stop', {
      type: 'content_block_stop',
      index: blockIndex,
    });
    blockIndex += 1;
  }

  const stopReason = mapStopReasonAnthropic(
    step.stopReason ??
      (Array.isArray(step.toolCalls) && step.toolCalls.length > 0
        ? 'tool_use'
        : 'end_turn'),
  );

  sseWrite(response, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: usage.outputTokens ?? 0 },
  });
  sseWrite(response, 'message_stop', { type: 'message_stop' });
  response.end();
}

function renderAnthropicJson(response, step, usage, model, priorToolUses = 0) {
  const content = [];
  if (step.thinking) {
    content.push({ type: 'thinking', thinking: step.thinking });
  }
  if (step.text) {
    content.push({ type: 'text', text: step.text });
  }
  for (const [i, toolCall] of (Array.isArray(step.toolCalls)
    ? step.toolCalls
    : []
  ).entries()) {
    content.push({
      type: 'tool_use',
      id: scriptedToolUseId(toolCall, i, priorToolUses),
      name: toolCall.name,
      input: toolCall.input ?? {},
    });
  }
  if (content.length === 0) {
    content.push({ type: 'text', text: '' });
  }
  jsonResponse(response, 200, {
    id: `msg_mock_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    model: model ?? MODEL_FALLBACK,
    content,
    stop_reason: mapStopReasonAnthropic(step.stopReason),
    stop_sequence: null,
    usage: {
      input_tokens: usage.inputTokens ?? 0,
      output_tokens: usage.outputTokens ?? 0,
      cache_read_input_tokens: usage.cacheReadInputTokens ?? 0,
      cache_creation_input_tokens: usage.cacheCreationInputTokens ?? 0,
    },
  });
}

export function buildResponsesEvents(step, usage, model) {
  const events = [];
  const responseId = `resp_mock_${randomUUID()}`;
  const base = {
    id: responseId,
    object: 'response',
    model: model ?? MODEL_FALLBACK,
    status: 'in_progress',
  };

  events.push({
    event: 'response.created',
    data: { type: 'response.created', response: base },
  });
  events.push({
    event: 'response.in_progress',
    data: { type: 'response.in_progress', response: base },
  });

  let outputIndex = 0;
  const outputItems = [];

  if (step.toolSearch) {
    const toolSearchItem = {
      id: `ts_mock_${responseId}_${outputIndex}`,
      type: 'tool_search_call',
      call_id: `call_search_mock_${responseId}_${outputIndex}`,
      status: 'completed',
      execution: 'client',
      arguments: step.toolSearch,
    };
    events.push({
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: toolSearchItem,
      },
    });
    events.push({
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: toolSearchItem,
      },
    });
    outputItems.push(toolSearchItem);
    outputIndex += 1;
  }

  if (step.text) {
    const itemId = `item_mock_${responseId}_${outputIndex}`;
    events.push({
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        output_index: outputIndex,
        item: { id: itemId, type: 'message', role: 'assistant', content: [] },
      },
    });
    events.push({
      event: 'response.content_part.added',
      data: {
        type: 'response.content_part.added',
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '' },
      },
    });
    for (const chunk of chunkText(step.text, step.chunkChars)) {
      events.push({
        event: 'response.output_text.delta',
        paced: true,
        data: {
          type: 'response.output_text.delta',
          item_id: itemId,
          output_index: outputIndex,
          content_index: 0,
          delta: chunk,
        },
      });
    }
    events.push({
      event: 'response.output_text.done',
      data: {
        type: 'response.output_text.done',
        item_id: itemId,
        output_index: outputIndex,
        content_index: 0,
        text: step.text,
      },
    });
    const messageItem = {
      id: itemId,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: step.text }],
    };
    events.push({
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: messageItem,
      },
    });
    outputItems.push(messageItem);
    outputIndex += 1;
  }

  for (const toolCall of Array.isArray(step.toolCalls) ? step.toolCalls : []) {
    const itemId = `fc_mock_${responseId}_${outputIndex}`;
    const callId = toolCall.id ?? `call_mock_${responseId}_${outputIndex}`;
    const custom = toolCall.type === 'custom';
    const functionCallItem = {
      id: itemId,
      type: custom ? 'custom_tool_call' : 'function_call',
      name: toolCall.name,
      ...(toolCall.namespace
        ? { namespace: openAiToolNamespace(toolCall) }
        : {}),
      call_id: callId,
      ...(custom
        ? { input: toolCall.input ?? '' }
        : { arguments: JSON.stringify(toolCall.input ?? {}) }),
    };
    if (custom) {
      events.push({
        event: 'response.output_item.added',
        data: {
          type: 'response.output_item.added',
          output_index: outputIndex,
          item: { ...functionCallItem, input: '' },
        },
      });
      events.push({
        event: 'response.custom_tool_call_input.delta',
        data: {
          type: 'response.custom_tool_call_input.delta',
          item_id: itemId,
          output_index: outputIndex,
          delta: functionCallItem.input,
        },
      });
      events.push({
        event: 'response.custom_tool_call_input.done',
        data: {
          type: 'response.custom_tool_call_input.done',
          item_id: itemId,
          output_index: outputIndex,
          input: functionCallItem.input,
        },
      });
    }
    events.push({
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        output_index: outputIndex,
        item: functionCallItem,
      },
    });
    outputItems.push(functionCallItem);
    outputIndex += 1;
  }

  events.push({
    event: 'response.completed',
    data: {
      type: 'response.completed',
      response: {
        ...base,
        status: 'completed',
        output: outputItems,
        usage: {
          input_tokens: usage.inputTokens ?? 0,
          output_tokens: usage.outputTokens ?? 0,
          total_tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
          input_tokens_details: {
            cached_tokens: usage.cacheReadInputTokens ?? 0,
          },
        },
      },
    },
  });

  return events;
}

async function renderResponsesStream(
  response,
  step,
  usage,
  model,
  scenarioKey,
) {
  startSseResponse(response);
  const events = buildResponsesEvents(step, usage, model);
  const pacedCount = events.filter((entry) => entry.paced).length;
  const totalMs =
    typeof step.streamMs === 'number' && step.streamMs > 0 ? step.streamMs : 0;
  const perChunkMs = totalMs > 0 && pacedCount > 0 ? totalMs / pacedCount : 0;
  let held = step.waitAfterText === undefined;
  for (const entry of events) {
    sseWrite(response, entry.event, entry.data);
    if (entry.paced && !held) {
      held = true;
      await waitAfterFirstText(step, scenarioKey);
    }
    if (entry.paced && perChunkMs > 0) {
      await delay(perChunkMs);
    }
  }
  response.end();
}

function renderResponsesJson(response, step, usage, model) {
  const events = buildResponsesEvents(step, usage, model);
  const completed = events.find(
    (entry) => entry.event === 'response.completed',
  );
  jsonResponse(response, 200, completed.data.response);
}

async function renderChatCompletionsStream(
  response,
  step,
  usage,
  model,
  scenarioKey,
) {
  startSseResponse(response);
  const id = `chatcmpl_mock_${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const baseChunk = {
    id,
    object: 'chat.completion.chunk',
    created,
    model: model ?? MODEL_FALLBACK,
  };

  sseWrite(response, undefined, {
    ...baseChunk,
    choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
  });

  if (step.text) {
    await pacedTextDeltas(step, scenarioKey, (chunk) => {
      sseWrite(response, undefined, {
        ...baseChunk,
        choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
      });
    });
  }

  const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
  for (const [i, toolCall] of toolCalls.entries()) {
    sseWrite(response, undefined, {
      ...baseChunk,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: i,
                id: `call_mock_${i}`,
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.input ?? {}),
                },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }

  const finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
  sseWrite(response, undefined, {
    ...baseChunk,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });
  sseWrite(response, undefined, {
    ...baseChunk,
    choices: [],
    usage: {
      prompt_tokens: usage.inputTokens ?? 0,
      completion_tokens: usage.outputTokens ?? 0,
      total_tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
    },
  });
  response.write('data: [DONE]\n\n');
  response.end();
}

function renderChatCompletionsJson(response, step, usage, model) {
  const message = { role: 'assistant', content: step.text ?? '' };
  const toolCalls = Array.isArray(step.toolCalls) ? step.toolCalls : [];
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls.map((toolCall, i) => ({
      id: `call_mock_${i}`,
      type: 'function',
      function: {
        name: toolCall.name,
        arguments: JSON.stringify(toolCall.input ?? {}),
      },
    }));
  }
  jsonResponse(response, 200, {
    id: `chatcmpl_mock_${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model ?? MODEL_FALLBACK,
    choices: [
      {
        index: 0,
        message,
        finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: usage.inputTokens ?? 0,
      completion_tokens: usage.outputTokens ?? 0,
      total_tokens: (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
    },
  });
}

function readJsonBody(request) {
  return new Promise((resolve) => {
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    request.on('error', () => resolve({}));
  });
}

function maybeRenderError(response, step) {
  const error = step?.error;
  if (!error) {
    return false;
  }
  if (
    typeof error === 'object' &&
    (error.kind === 'disconnect' || error.kind === 'midstream')
  ) {
    return false;
  }
  if (typeof error === 'object' && error.code === 'mock_unmatched') {
    jsonResponse(response, 500, {
      error: {
        type: 'mock_unmatched',
        code: 'mock_unmatched',
        message: error.message ?? 'No mock LLM step matched the request.',
      },
    });
    return true;
  }
  if (error === 'usage_limit' || error.type === 'usage_limit') {
    jsonResponse(response, 429, {
      type: 'error',
      error: {
        type: 'rate_limit_error',
        message: 'Usage limit reached.',
      },
    });
    return true;
  }
  if (error === 'rate_limit' || error.type === 'rate_limit') {
    jsonResponse(response, 429, {
      type: 'error',
      error: { type: 'rate_limit_error', message: 'Rate limited.' },
    });
    return true;
  }
  if (error === 'no_billing_source' || error.type === 'no_billing_source') {
    const correlationId = randomUUID();
    response.setHeader('x-canopy-request-id', correlationId);
    jsonResponse(response, 402, {
      error: {
        canopy_proxy: NO_BILLING_SOURCE_ERROR.canopy_proxy,
        code: NO_BILLING_SOURCE_ERROR.code,
        correlation_id: correlationId,
        message: NO_BILLING_SOURCE_ERROR.message,
      },
    });
    return true;
  }
  const status = typeof error.status === 'number' ? error.status : 500;
  const responseError = {
    type: 'api_error',
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    message: error.message ?? 'Mock error.',
  };
  jsonResponse(response, status, {
    type: 'error',
    error: responseError,
  });
  return true;
}

function setObservationError(observation, errorClass) {
  if (observation && typeof observation === 'object' && errorClass) {
    observation.errorClass = errorClass;
  }
}

function stepErrorClass(step) {
  const error = step?.error;
  if (!error) return undefined;
  if (error.kind === 'disconnect' || error.kind === 'midstream') {
    return `mock_${error.kind}`;
  }
  return classifyResponsesStepError(step)?.code ?? 'server_error';
}

async function waitBeforeRendering(step, scenarioKey, observation, response) {
  if (step?.waitFor !== undefined) {
    try {
      const timeoutMs =
        typeof step.barrierTimeoutMs === 'number'
          ? step.barrierTimeoutMs
          : 30_000;
      await waitForBarrier(scenarioKey, step.waitFor, timeoutMs);
    } catch (error) {
      const code =
        typeof error?.code === 'string' ? error.code : 'mock_barrier_error';
      const message =
        typeof error?.message === 'string'
          ? error.message
          : 'Mock barrier failed.';
      setObservationError(observation, code);
      jsonResponse(response, 500, {
        error: { type: code, code, message },
      });
      return false;
    }
  }

  if (typeof step?.delayMs === 'number' && step.delayMs > 0) {
    await delay(step.delayMs);
  }
  return true;
}

function isStructuralSseFrame(frame) {
  const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
  if (!dataLine) return false;
  const value = dataLine.slice('data:'.length).trim();
  if (value === '[DONE]') return true;
  try {
    const payload = JSON.parse(value);
    if (
      payload.type === 'content_block_delta' ||
      (typeof payload.type === 'string' && payload.type.endsWith('.delta'))
    ) {
      return false;
    }
    if (Array.isArray(payload.choices)) {
      if (payload.usage) return true;
      return payload.choices.some(
        (choice) =>
          choice?.finish_reason != null ||
          choice?.delta?.role !== undefined ||
          !choice?.delta,
      );
    }
  } catch {}
  return true;
}

function closeSseAfterStructuralFrames(response, afterFrames) {
  const limit =
    Number.isSafeInteger(afterFrames) && afterFrames >= 0 ? afterFrames : 1;
  const originalWrite = response.write.bind(response);
  const originalEnd = response.end.bind(response);
  let buffered = '';
  let structuralFrames = 0;
  let closed = false;

  response.write = (chunk, encoding, callback) => {
    if (closed) {
      if (typeof encoding === 'function') encoding();
      else if (typeof callback === 'function') callback();
      return false;
    }
    buffered += Buffer.isBuffer(chunk)
      ? chunk.toString(typeof encoding === 'string' ? encoding : 'utf8')
      : String(chunk);

    let frameEnd = buffered.indexOf('\n\n');
    while (frameEnd !== -1) {
      const frame = buffered.slice(0, frameEnd + 2);
      buffered = buffered.slice(frameEnd + 2);
      const structural = isStructuralSseFrame(frame);
      if (structural && limit === 0) {
        closed = true;
        response.destroy();
        return false;
      }

      const result = originalWrite(frame, encoding, callback);
      if (structural) {
        structuralFrames += 1;
        if (structuralFrames >= limit) {
          closed = true;
          response.destroy();
          return false;
        }
      }
      frameEnd = buffered.indexOf('\n\n');
    }
    return true;
  };

  response.end = (...args) => (closed ? response : originalEnd(...args));
}

const ANTHROPIC_PROXY_PREFIX = '/api/v1/llm-proxy/anthropic';
const OPENAI_PROXY_PREFIX = '/api/v1/llm-proxy/openai/responses';

export function normalizeLlmProxyPath(pathname) {
  if (
    pathname === ANTHROPIC_PROXY_PREFIX ||
    pathname.startsWith(`${ANTHROPIC_PROXY_PREFIX}/`)
  ) {
    return {
      pathname: pathname.slice(ANTHROPIC_PROXY_PREFIX.length) || '/',
      proxyTag: 'anthropic',
    };
  }
  if (pathname.startsWith(`${OPENAI_PROXY_PREFIX}/`)) {
    return {
      pathname: `/v1${pathname.slice(OPENAI_PROXY_PREFIX.length)}`,
      proxyTag: 'openai',
    };
  }
  return { pathname, proxyTag: null };
}

const CODEX_REMOVED_TOOLS_HEADER =
  'The following tools are no longer available. Do not call them:';
const CODEX_REMOVED_NAMESPACES_HEADER =
  'The following namespaces are no longer available. Do not call tools in them unless those tools are declared in a later update:';

function developerMessageText(item) {
  if (item?.role !== 'developer') return '';
  if (typeof item.content === 'string') return item.content;
  return Array.isArray(item.content)
    ? item.content
        .map((part) => (typeof part?.text === 'string' ? part.text : ''))
        .join('\n')
    : '';
}

function removedToolSections(text) {
  const removed = { namespaces: [], tools: [] };
  let section;
  for (const line of text.split('\n')) {
    if (line === CODEX_REMOVED_NAMESPACES_HEADER) section = removed.namespaces;
    else if (line === CODEX_REMOVED_TOOLS_HEADER) section = removed.tools;
    else if (section && line.startsWith('- ')) section.push(line.slice(2));
    else section = undefined;
  }
  return removed;
}

export function currentRequestTools(body) {
  const topLevel = Array.isArray(body.tools) ? body.tools : [];
  const catalog = new Map();
  const nameOf = (tool) => toolDefinitionName(tool) ?? tool?.type;
  for (const item of Array.isArray(body.input) ? body.input : []) {
    if (item?.type === 'additional_tools' && Array.isArray(item.tools)) {
      for (const tool of item.tools) {
        const name = nameOf(tool);
        if (typeof name !== 'string') continue;
        if (!Array.isArray(tool.tools)) {
          catalog.set(name, { kind: 'tool', definition: tool });
          continue;
        }
        const previous = catalog.get(name);
        const members = new Map(
          previous?.kind === 'namespace' ? previous.members : [],
        );
        for (const member of tool.tools) {
          const memberName = nameOf(member);
          if (typeof memberName === 'string') members.set(memberName, member);
        }
        catalog.set(name, { kind: 'namespace', header: tool, members });
      }
      continue;
    }
    const { namespaces, tools } = removedToolSections(
      developerMessageText(item),
    );
    for (const namespace of namespaces) catalog.delete(namespace);
    for (const qualified of tools) {
      const dot = qualified.indexOf('.');
      if (dot === -1) {
        catalog.delete(qualified);
        continue;
      }
      const entry = catalog.get(qualified.slice(0, dot));
      if (entry?.kind === 'namespace')
        entry.members.delete(qualified.slice(dot + 1));
    }
  }
  const folded = [...catalog.values()].flatMap((entry) =>
    entry.kind === 'tool'
      ? [entry.definition]
      : entry.members.size > 0
        ? [{ ...entry.header, tools: [...entry.members.values()] }]
        : [],
  );
  return [...topLevel, ...folded];
}

export async function handleLlmRequest(request, response, url) {
  const { pathname, proxyTag } = normalizeLlmProxyPath(url.pathname);
  const method = request.method;

  if (method === 'GET' && pathname === '/v1/models') {
    jsonResponse(response, 200, {
      object: 'list',
      data: [{ id: MODEL_FALLBACK, object: 'model', owned_by: 'canopy-mock' }],
    });
    return true;
  }

  if (method !== 'POST') {
    return false;
  }

  if (pathname === '/v1/messages/count_tokens') {
    const parsed = await readJsonBody(request);
    const body = parsed && typeof parsed === 'object' ? parsed : {};
    journalInferenceRequest(
      body,
      'anthropic',
      {
        key:
          keyFromBearer(request) ??
          keyFromApiKey(request, { header: 'x-api-key' }),
        transport: 'http',
        route: pathname,
        broker: proxyTag !== null,
      },
      mockRequestTagFromText(collectAnthropicUserText(body)),
    );
    jsonResponse(response, 200, { input_tokens: 1200 });
    return true;
  }

  const isAnthropic = pathname === '/v1/messages';
  const isResponses = pathname === '/v1/responses';
  const isChat = pathname === '/v1/chat/completions';
  if (!isAnthropic && !isResponses && !isChat) {
    return false;
  }

  const body = await readJsonBody(request);
  const stream = body.stream === true;
  const model = typeof body.model === 'string' ? body.model : undefined;

  const invalidLunaReasoningEffort =
    isResponses &&
    (model === 'gpt-5.6-luna' || model === 'openai/gpt-5.6-luna') &&
    body.reasoning?.effort === 'minimal';

  const credentialKey =
    keyFromBearer(request) ?? keyFromApiKey(request, { header: 'x-api-key' });
  const context = {
    key: credentialKey,
    transport: 'http',
    route: pathname,
    broker: proxyTag !== null,
  };

  const userText = isAnthropic
    ? collectAnthropicUserText(body)
    : collectOpenAiUserText(body);
  const systemText = isAnthropic
    ? collectAnthropicSystemText(body)
    : collectOpenAiSystemText(body);
  const assistantTurns = isAnthropic
    ? countAnthropicAssistantTurns(body)
    : countOpenAiAssistantTurns(body);
  const assistantToolNames = isAnthropic
    ? collectAnthropicAssistantToolNames(body)
    : collectOpenAiAssistantToolNames(body);
  const completedToolNames = isAnthropic
    ? []
    : collectOpenAiCompletedToolNames(body);
  const assistantTurnsAfterResume = isAnthropic
    ? countAnthropicAssistantTurnsAfterResume(body)
    : null;
  const requestTag = mockRequestTagFromText(userText);
  const assistantTurnsAfterRequestTag = isAnthropic
    ? countAnthropicAssistantTurnsAfterRequestTag(body, requestTag)
    : null;

  if (invalidLunaReasoningEffort) {
    const { scenarioKey } = resolveScenarioForUserText(userText, credentialKey);
    const observation = recordLlmRequest(body, 'openai', context, scenarioKey, {
      requestTag,
    });
    setObservationError(observation, 'invalid_value');
    jsonResponse(response, 400, {
      error: {
        code: 'invalid_value',
        message:
          "Invalid 'reasoning.effort': 'minimal' is not supported for gpt-5.6-luna",
        param: 'reasoning.effort',
        type: 'invalid_request_error',
      },
    });
    return true;
  }

  let scenario;
  let scenarioKey;
  let conversationId;
  let openAiStepCursor = assistantTurns;
  let step;
  let usage;
  let observation;

  if (isAnthropic) {
    const resolvedScenario = resolveScenarioForUserText(
      userText,
      credentialKey,
    );
    scenario = resolvedScenario.scenario;
    scenarioKey = resolvedScenario.scenarioKey;
    const resolved = resolveCannedStep({
      conversationKey: resolvedScenario.conversationKey,
      userText,
      systemText,
      assistantTurns,
      assistantToolNames,
      assistantTurnsAfterResume,
      assistantTurnsAfterRequestTag,
      scenario,
    });
    const selected = resolveContextStep(
      resolved.step,
      resolved.usage,
      scenario,
      scenarioKey,
      context,
    );
    step = selected.step;
    usage = selected.usage;
    conversationId = resolved.conversationId;
    observation = recordLlmRequest(body, 'anthropic', context, scenarioKey, {
      stepId: step.stepId,
      attempt: selected.attempt,
      requestTag,
    });
    recordRequestTextObservers(
      conversationId ?? scenarioKey,
      scenario,
      body,
      userText,
      systemText,
    );
  } else {
    const reply = resolveResponsesReply(body, context);
    step = reply.step;
    usage = reply.usage;
    conversationId = reply.conversationId;
    scenarioKey = reply.scenarioKey;
    observation = reply.observation;
    scenario = resolveScenarioForUserText(userText, credentialKey).scenario;
    openAiStepCursor = resolveOpenAiStepCursor(
      assistantTurns,
      completedToolNames,
      scenario,
    );
  }

  recordScenarioActivity(conversationId, 'llmRequests');
  if (model !== undefined) {
    recordScenarioActivity(conversationId, `llmModel:${model}`);
  }
  const helperId = matchHelperFingerprint(systemText)?.id;
  if (helperId) {
    recordScenarioActivity(
      markerFromText(userText) ?? scenarioKey,
      `helperRequests:${helperId}`,
    );
  }
  if (proxyTag && getScenario(credentialKey).cloud?.managedSurvival === true) {
    recordScenarioActivity(credentialKey, 'managedProxyAuthenticated');
    if (requestTag)
      recordScenarioActivity(
        credentialKey,
        `managedProxyAuthenticated:${requestTag}`,
      );
  }
  if (proxyTag) {
    recordScenarioActivity(conversationId, `llmProxy:${proxyTag}`);
  }
  if (!isAnthropic) {
    recordScenarioActivity(
      conversationId,
      `openAiStepCursor:${openAiStepCursor}`,
    );
    for (const name of completedToolNames) {
      recordScenarioActivity(conversationId, `completedTool:${name}`);
    }
  }
  if (requestTag) {
    recordScenarioActivity(conversationId, `llmRequests:${requestTag}`);
  }

  if (!(await waitBeforeRendering(step, scenarioKey, observation, response))) {
    return true;
  }
  if (getScenario(credentialKey)?.gatewayCredential?.rejected === true) {
    setObservationError(observation, 'authentication_error');
    jsonResponse(response, 401, {
      type: 'error',
      error: {
        type: 'authentication_error',
        code: 'invalid_api_key',
        message: 'Invalid API key.',
      },
    });
    return true;
  }
  setObservationError(observation, stepErrorClass(step));
  const lifecycleError = step?.error;
  if (lifecycleError?.kind === 'disconnect') {
    response.destroy();
    return true;
  }
  if (lifecycleError?.kind === 'midstream') {
    if (!stream) {
      response.destroy();
      return true;
    }
    closeSseAfterStructuralFrames(response, lifecycleError.afterFrames);
  }

  const materializedStep = materializeCannedStep(step, body);
  if (maybeRenderError(response, materializedStep)) {
    return true;
  }

  if (isAnthropic) {
    if (conversationId && scenario.llm?.captureStreamTiming) {
      const steps = scenario.llm.steps;
      const final = step === steps.at(-1);
      if (step === steps[0] || final)
        response.once('finish', () =>
          recordStreamResponse(conversationId, final),
        );
    }
    const priorToolUses = countPriorToolUses(body);
    if (stream) {
      await renderAnthropicStream(
        response,
        materializedStep,
        usage,
        model,
        scenarioKey,
        priorToolUses,
      );
    } else {
      renderAnthropicJson(
        response,
        materializedStep,
        usage,
        model,
        priorToolUses,
      );
    }
    return true;
  }

  if (isResponses) {
    if (stream) {
      await renderResponsesStream(
        response,
        materializedStep,
        usage,
        model,
        scenarioKey,
      );
    } else {
      renderResponsesJson(response, materializedStep, usage, model);
    }
    return true;
  }

  if (stream) {
    await renderChatCompletionsStream(
      response,
      materializedStep,
      usage,
      model,
      scenarioKey,
    );
  } else {
    renderChatCompletionsJson(response, materializedStep, usage, model);
  }
  return true;
}
