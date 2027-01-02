import { DefaultRedactor, MemoryEngine } from '@canopy/memory-engine';
import { loggerFor } from '@/lib/logger';
import { getMemoryConfig } from './config';
import { GatewayEmbedder } from './embedder';
import { hashMemoryText } from './hash';
import { GatewayLlmJson } from '@/lib/ai-gateway/llm';
import { GatewayReranker } from './reranker';
import { PrismaMemoryStore } from './store';

const logger = loggerFor('memory-engine');
let engine: MemoryEngine | undefined;

export function getMemoryEngine(): MemoryEngine {
  engine ??= new MemoryEngine({
    store: new PrismaMemoryStore(),
    embedder: new GatewayEmbedder(),
    llm: new GatewayLlmJson(),
    reranker: new GatewayReranker(),
    redactor: new DefaultRedactor(),
    hash: hashMemoryText,
    config: getMemoryConfig,
    log: (event) => logger.info('Memory engine event', { event }),
  });
  return engine;
}
