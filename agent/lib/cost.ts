import { setTimeout } from "node:timers/promises";
import { gateway } from "ai";

export type Prices = {
  minInput: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}[];

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type ReviewUsage = Record<string, { model: string; usage: Usage }>;

/** Estimate all saved usage, or keep it unpriced until the catalog recovers. */
export async function usageCost(steps: ReviewUsage): Promise<number | null> {
  let total = 0;
  for (const { model, usage } of Object.values(steps)) {
    const prices = await pricesFor(model);
    if (!prices) return null;
    total += stepCost(usage, prices);
  }
  return total;
}

interface Tier {
  cost: string;
  min: number;
}

// One model's entry in AI Gateway's /v1/models. The AI SDK's catalog leaves
// out the long-context tiers, which Terra and Sol have.
export interface CatalogPricing {
  input: string;
  output: string;
  input_cache_read?: string;
  input_cache_write?: string;
  input_tiers?: Tier[];
  output_tiers?: Tier[];
  input_cache_read_tiers?: Tier[];
  input_cache_write_tiers?: Tier[];
}

/**
 * A model's rates per token by tier, lowest first. A call whose input reaches
 * a tier's minimum pays that tier's rate on every token.
 */
export function pricesOf(pricing: CatalogPricing): Prices {
  const mins = [0, ...(pricing.input_tiers ?? []).map((t) => t.min)];
  const at = (min: number, base?: string, tiers?: Tier[]) =>
    Number(
      tiers?.filter((t) => t.min <= min).at(-1)?.cost ?? base ?? pricing.input,
    );
  return [...new Set(mins)].map((minInput) => ({
    minInput,
    input: at(minInput, pricing.input, pricing.input_tiers),
    output: at(minInput, pricing.output, pricing.output_tiers),
    cacheRead: at(
      minInput,
      pricing.input_cache_read,
      pricing.input_cache_read_tiers,
    ),
    cacheWrite: at(
      minInput,
      pricing.input_cache_write,
      pricing.input_cache_write_tiers,
    ),
  }));
}

// Cache known prices. A failed read or missing model refreshes on the next
// call. A read that takes over 10 s fails, so a stalled catalog never holds a
// step.
let catalog: Promise<Map<string, Prices>> | undefined;

/** A model's market prices, or null when the catalog has none. */
export async function pricesFor(model: string): Promise<Prices | null> {
  catalog ??= fetch("https://ai-gateway.vercel.sh/v1/models", {
    signal: AbortSignal.timeout(10_000),
  }).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { data } = (await response.json()) as {
      data: { id: string; pricing?: CatalogPricing | null }[];
    };
    return new Map(
      data.flatMap(({ id, pricing }) =>
        pricing ? [[id, pricesOf(pricing)] as const] : [],
      ),
    );
  });
  try {
    const prices = (await catalog).get(model);
    if (!prices) catalog = undefined;
    return prices ?? null;
  } catch (error) {
    console.warn("Could not read AI Gateway prices", { error });
    catalog = undefined;
    return null;
  }
}

/** A step's market cost. Eve's input count includes the cached tokens. */
export function stepCost(usage: Usage, prices: Prices): number {
  const input = usage.inputTokens ?? 0;
  const rate = prices.filter((r) => input >= r.minInput).at(-1) ?? prices[0];
  const read = usage.cacheReadTokens ?? 0;
  const write = usage.cacheWriteTokens ?? 0;
  const fresh = Math.max(0, input - read - write);
  return (
    fresh * rate.input +
    read * rate.cacheRead +
    write * rate.cacheWrite +
    (usage.outputTokens ?? 0) * rate.output
  );
}

// Sums AI Gateway's upstream_inference_cost. BYOK routes report a totalCost of
// 0, so the upstream cost is the bill. A call that the Gateway serves on
// Vercel's keys is not BYOK, and its totalCost is the bill. A new generation
// can take about 14 s to appear in the Gateway's records, so each lookup
// retries for 30 s. One that never appears leaves the cost empty, and the
// review keeps its generation IDs for a recount.
export async function upstreamCost(
  ids: readonly string[],
): Promise<number | null> {
  let total = 0;
  for (let i = 0; i < ids.length; i += 8) {
    const costs = await Promise.all(ids.slice(i, i + 8).map(generationCost));
    for (const cost of costs) {
      if (cost === null) return null;
      total += cost;
    }
  }
  return total;
}

async function generationCost(id: string): Promise<number | null> {
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const info = await gateway.getGenerationInfo({ id });
      return info.isByok ? info.upstreamInferenceCost : info.totalCost;
    } catch (error) {
      if (attempt === 6) {
        console.warn("Could not read a generation's cost", { id, error });
      } else {
        await setTimeout(2000 * attempt);
      }
    }
  }
  return null;
}
