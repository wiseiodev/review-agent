import type { GPT_ROUTES } from "./db/schema";

// `as const` keeps each ID a literal type when an object literal holds it.
export const CLAUDE = "anthropic/claude-sonnet-5.5" as const;
export const HAIKU = "anthropic/claude-haiku-5.5" as const;
export const OPUS = "anthropic/claude-opus-5.5" as const;
export const SOL = "openai/gpt-6.2-sol" as const;
export const ASTRA = "openai/gpt-6.2-astra" as const;
export const TERRA = "openai/gpt-6.1-terra" as const;
export const LUNA = "openai/gpt-6-luna" as const;

// The reviewer models, in the admin's order. agent/lib/route.ts gives each
// one its provider options.
export const MODEL_NAMES = {
  [TERRA]: "GPT-6.1 Terra",
  [SOL]: "GPT-6.2 Sol",
  [ASTRA]: "GPT-6.2 Astra",
  [LUNA]: "GPT-6 Luna",
  [CLAUDE]: "Claude Sonnet 5.5",
  [OPUS]: "Claude Opus 5.5",
  [HAIKU]: "Claude Haiku 5.5",
} as const;

export type ModelId = keyof typeof MODEL_NAMES;

// An own key only, so an inherited name such as `constructor` is no model.
export const isModelId = (id: string): id is ModelId =>
  Object.hasOwn(MODEL_NAMES, id);

// The model of each GPT route (`repo_settings.gpt_route`).
export const GPT_ROUTE_MODELS = {
  terra: TERRA,
  sol: SOL,
  astra: ASTRA,
  luna: LUNA,
} as const satisfies Record<(typeof GPT_ROUTES)[number], ModelId>;
