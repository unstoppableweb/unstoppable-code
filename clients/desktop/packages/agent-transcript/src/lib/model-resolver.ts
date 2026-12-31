import type { ChatModel } from '../types';

export interface TranscriptModelResolver {
  resolveModelAlias(model: string): string;
  resolveKnownModel(model: string): ChatModel | undefined;
  resolveRuntimeModel(model: string): ChatModel | undefined;
  getModelDisplayName(model: string): string;
  getModelContextWindow(
    model: string,
    aiCreditsRouted?: boolean,
  ): number | undefined;
}

const identityResolver: TranscriptModelResolver = {
  resolveModelAlias: (model) => model,
  resolveKnownModel: () => undefined,
  resolveRuntimeModel: () => undefined,
  getModelDisplayName: (model) => model,
  getModelContextWindow: () => undefined,
};

let activeResolver: TranscriptModelResolver = identityResolver;

export function setTranscriptModelResolver(
  resolver: TranscriptModelResolver,
): void {
  activeResolver = resolver;
}

export function resolveModelAlias(model: string): string {
  return activeResolver.resolveModelAlias(model);
}

export function resolveKnownModel(model: string): ChatModel | undefined {
  return activeResolver.resolveKnownModel(model);
}

export function resolveRuntimeModel(model: string): ChatModel | undefined {
  return activeResolver.resolveRuntimeModel(model);
}

export function getModelDisplayName(model: string): string {
  return activeResolver.getModelDisplayName(model);
}

export function getModelContextWindow(
  model: string,
  aiCreditsRouted?: boolean,
): number | undefined {
  return activeResolver.getModelContextWindow(model, aiCreditsRouted);
}
