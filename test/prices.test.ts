import { describe, expect, it } from "vitest";
import { costOf, pricesOf } from "../src/policy/prices.ts";

const apiKey = "sk-test-0123456789";
const usage = { inputTokens: 100_000, cachedInputTokens: 60_000, cacheWriteTokens: 30_000, outputTokens: 1000 };

describe("the prices of a model", () => {
  it("are those an admin has set, else OpenAI's own where slaim knows them", () => {
    const own = { input: 1, output: 2 };
    expect(pricesOf({ provider: "openai", apiKey })).toMatchObject({ input: 2, output: 10 });
    expect(pricesOf({ provider: "chatgpt", account: "a", model: "gpt-6.2-sol" })).toMatchObject({ input: 2, output: 10 });
    expect(pricesOf({ provider: "openai", apiKey, prices: own })).toEqual(own);
    expect(pricesOf({ provider: "openai", apiKey, baseURL: "https://proxy.test/v1", prices: own })).toEqual(own);
    expect(pricesOf({ provider: "openai", apiKey, baseURL: "https://proxy.test/v1" })).toBeNull();
    expect(pricesOf({ provider: "openai", apiKey, model: "toString" })).toBeNull();
    expect(pricesOf({ provider: "anthropic", apiKey, model: "gpt-6.2-sol" })).toBeNull();
  });
});

describe("the cost of a call", () => {
  const list = pricesOf({ provider: "openai", apiKey });

  it("counts each part of the input at its own price", () => {
    expect(costOf(usage, list)).toBeCloseTo(0.01 * 2 + 0.06 * 0.1 + 0.03 * 2.5 + 0.001 * 10, 10);
    expect(costOf({ ...usage, cacheWriteTokens: null }, list)).toBeCloseTo(0.04 * 2 + 0.06 * 0.1 + 0.001 * 10, 10);
    expect(costOf(usage, { input: 2, output: 10 })).toBeCloseTo(0.1 * 2 + 0.001 * 10, 10);
    expect(costOf(usage, { input: 2, cachedInput: 0, cacheWrite: 0, output: 0 })).toBeCloseTo(0.01 * 2, 10);
  });

  it("is higher for all of a call with more than 272,000 tokens in", () => {
    const long = { inputTokens: 272_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1000 };
    expect(costOf(long, list)).toBeCloseTo(0.272 * 2 + 0.001 * 10, 10);
    expect(costOf({ ...long, inputTokens: 272_001 }, list)).toBeCloseTo(0.272001 * 4 + 0.001 * 15, 10);
  });

  it("is not told without prices, or if the provider does not say what was used", () => {
    expect(costOf(usage, null)).toBeNull();
    for (const part of ["inputTokens", "cachedInputTokens", "outputTokens"]) expect(costOf({ ...usage, [part]: null }, list), part).toBeNull();
  });
});
