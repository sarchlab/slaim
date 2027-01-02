import { modelName } from "./model.ts";
import type { ModelSettings } from "../settings.ts";

/** What a provider charges for the tokens of a call, in US dollars per million. */
export interface Prices {
  input: number;
  /** Of input read from the provider's cache, and written to it; as `input` if they are not given. */
  cachedInput?: number | undefined;
  cacheWrite?: number | undefined;
  output: number;
}

/** A provider's list prices: other ones may hold for the whole of a call with more input than `above`. */
interface ListPrices extends Prices {
  long?: Prices & { above: number };
}

/** The tokens of one call; the cached and the written ones are parts of the input. Null: the provider did not say. */
export interface Usage {
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
}

/** OpenAI's, from https://developers.openai.com/api/docs/pricing on 2027-01-02. */
const OPENAI: Record<string, ListPrices> = {
  "gpt-6.2-sol": {
    input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10,
    long: { above: 272_000, input: 4, cachedInput: 0.2, cacheWrite: 5, output: 15 },
  },
  "gpt-6.1-terra": {
    input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5,
    long: { above: 272_000, input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 7.5 },
  },
  "gpt-6-luna": {
    input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5,
    long: { above: 272_000, input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 0.75 },
  },
};

/**
 * The prices of a model: those an admin has set, else OpenAI's own if slaim
 * knows them. Another server at a base URL may charge anything.
 */
export function pricesOf(settings: ModelSettings): ListPrices | null {
  if (settings.prices) return settings.prices;
  if (settings.provider === "anthropic" || (settings.provider === "openai" && settings.baseURL !== undefined)) return null;
  const name = modelName(settings);
  return Object.hasOwn(OPENAI, name) ? OPENAI[name]! : null;
}

/** What a call costs, in US dollars; null if that cannot be told. */
export function costOf({ inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens }: Usage, prices: ListPrices | null): number | null {
  if (prices === null || inputTokens === null || cachedInputTokens === null || outputTokens === null) return null;
  const { input, cachedInput = input, cacheWrite = input, output } = prices.long && inputTokens > prices.long.above ? prices.long : prices;
  // Who does not speak of writing to the cache does not charge for it.
  const written = cacheWriteTokens ?? 0;
  return ((inputTokens - cachedInputTokens - written) * input + cachedInputTokens * cachedInput + written * cacheWrite + outputTokens * output) / 1e6;
}
