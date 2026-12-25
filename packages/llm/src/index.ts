export { classifyError, ModelError, type ModelErrorKind } from './errors';
export { CircuitBreaker, createGateway, type CallRecord, type GatewayOptions } from './gateway';
export { leakGuard } from './plugins';
export { createModel, type ModelFactory } from './providers';
export { costMicros, DEFAULT_MODEL, modelInfo, MODELS, type ModelInfo, type ModelPlugin } from './registry';
export type { FinishReason, ModelEvent, ModelMessage, ModelPort, ModelRef, ModelRequest, ProviderName, ToolCall, ToolSpec } from './types';
