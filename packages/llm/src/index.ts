export { classifyError, ModelError, type ModelErrorKind } from './errors';
export { announceModelMetrics, CircuitBreaker, createGateway, type CallRecord, type GatewayOptions } from './gateway';
export { leakGuard } from './plugins';
export { createModel, type ModelFactory } from './providers';
export { costMicros, DEFAULT_MODEL, modelInfo, MODELS, type ModelInfo, type ModelPlugin } from './registry';
export { PROVIDERS } from './types';
export type { FinishReason, ModelEvent, ModelMessage, ModelPort, ModelRef, ModelRequest, ProviderName, ToolCall, ToolSpec } from './types';
export { canEmbed, announceEmbeddingMetrics, createEmbedder, DEFAULT_EMBEDDING_MODEL, EMBEDDING_PROVIDERS, type EmbedderOptions, type EmbeddingPort, type EmbedRequest, type EmbedResult } from './embeddings';
