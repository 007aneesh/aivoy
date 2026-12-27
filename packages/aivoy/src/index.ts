// Public API
export { Concierge, type ConciergeProps } from './ui/Concierge';
export { ConciergeProvider, type ConciergeProviderProps, type CloudConfig } from './core/ConciergeProvider';
// v2 protocol: the aivoy runtime holds conversations. Pass `cloud={{ client: new V2Client({...}), storageKey }}`.
export { V2Client, V2Error, type V2ClientOptions } from './v2/client';
// For an `adapter` whose server sleeps. `V2Client` has its own.
export { Readiness, type ReadinessOptions } from './core/readiness';
export type { V2Engine } from './v2/engine';
export { useConcierge } from './core/useConcierge';
export { defineTool } from './core/types';
export type {
  AssistantConfig,
  Card,
  CardPart,
  ChatAdapter,
  ChatChunk,
  ChatRequest,
  ConciergeEvent,
  Message,
  Citation,
  MessagePart,
  PersistenceConfig,
  Role,
  TextPart,
  ThemeConfig,
  Tool,
  ToolCallRecord,
  ToolRunContext,
} from './core/types';

// Card schemas (for consumers writing tools that return structured data)
export {
  ListingCardSchema,
  ListingCardsSchema,
  ProductCardSchema,
  ProductCardsSchema,
  LinkCardSchema,
  type ListingCardData,
  type ProductCardData,
  type LinkCardData,
} from './schemas/card';

// Built-in card components — exported so consumers can compose them in custom layouts.
export { ListingCards } from './ui/cards/ListingCard';
export { ProductCards } from './ui/cards/ProductCard';
export { LinkCard } from './ui/cards/LinkCard';
export { CardRenderer } from './ui/cards/CardRenderer';
