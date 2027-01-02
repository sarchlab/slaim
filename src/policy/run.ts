import { generateText, isStepCount, type ContentPart, type LanguageModel, type StopCondition, type ToolSet } from "ai";
import type { AgentToolCall, Store } from "../db.ts";
import { modelError } from "./model.ts";
import type { Usage } from "./prices.ts";
import type { Redact } from "./redact.ts";

/** The error of a run that ended because the head did; the provider has not failed. */
export const INTERRUPTED = "The head stopped during this run.";

/** The error of a run that ended because an admin turned the agent off. */
export const TURNED_OFF = "The agent was turned off during this run.";

/** The model of a run, and what is the same for all runs. */
export interface RunOptions {
  model: LanguageModel;
  /** For the record. */
  provider: string;
  modelName: string;
  /** What a step costs; null if that cannot be told. */
  cost: (usage: Usage) => number | null;
  /** Takes the API keys out of everything that is stored. */
  redact: Redact;
  /** Stops the run; the reason is the run's error. */
  signal: AbortSignal;
}

/** The tool calls of one step, each with what came back, without API keys; the tools have taken them out of their results. */
function toolCalls(content: ContentPart<ToolSet>[], tools: ToolSet, redact: Redact): AgentToolCall[] {
  return content
    .filter((part) => part.type === "tool-call")
    .map(({ toolCallId, toolName, input: given }) => {
      // The model may also have asked for a tool that does not exist.
      const tool = Object.hasOwn(tools, toolName) ? toolName : redact(toolName);
      const input = redact(given);
      const result = content.find((part) => (part.type === "tool-result" || part.type === "tool-error") && part.toolCallId === toolCallId);
      if (result?.type === "tool-result") return { tool, input, output: result.output };
      const error = result?.type === "tool-error" ? result.error : "no result";
      return { tool, input, error: redact(String(error)) };
    });
}

/**
 * Lets a model work with tools until it is done, and records each of its steps
 * and how the run ended. Returns whether it succeeded.
 */
export async function runModel(
  store: Store,
  runId: number,
  { model, cost, redact, signal }: RunOptions,
  { maxSteps, stepEnded, doneWith, ...task }: {
    instructions: string;
    prompt: string;
    tools: ToolSet;
    maxSteps: number;
    /** Called after each step. */
    stepEnded?: () => void;
    /** Of a run whose end is a tool call: null until that was made, then the run's summary. Else the model's last words are both. */
    doneWith?: () => string | null;
  },
): Promise<boolean> {
  let steps = 0;
  let unrecorded: unknown;
  // Also for a model that does not heed the signal: whatever it answers later, the tools refuse and no step is recorded.
  const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  const done: StopCondition<ToolSet> = () => doneWith !== undefined && doneWith() !== null;
  try {
    const result = await Promise.race([
      stopped,
      generateText({
        model,
        ...task,
        // Nobody sees an answer past a step that could not be recorded: no more steps then.
        stopWhen: [isStepCount(maxSteps), () => unrecorded !== undefined, done],
        abortSignal: signal,
        // Some tools wait for the records, but what the calls of a step change must be in their order.
        toolCallConcurrency: 1,
        // A failed call fails the attempt, so that every one is on record; the engine tries again.
        maxRetries: 0,
        onStepEnd: ({ reasoningText, text, content, usage }) => {
          stepEnded?.();
          if (signal.aborted) return;
          try {
            const used: Usage = {
              inputTokens: usage.inputTokens ?? null,
              cachedInputTokens: usage.inputTokenDetails.cacheReadTokens ?? null,
              cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens ?? null,
              outputTokens: usage.outputTokens ?? null,
            };
            store.addAgentStep(runId, {
              step: ++steps,
              reasoning: redact(reasoningText || null),
              text: redact(text),
              toolCalls: toolCalls(content, task.tools, redact),
              ...used,
              costUsd: cost(used),
            });
          } catch (e) {
            unrecorded = e; // the SDK ignores what a callback throws
          }
        },
      }),
    ]);
    if (unrecorded !== undefined) throw unrecorded;
    const summary = doneWith?.();
    if (typeof summary !== "string") {
      if (result.finishReason === "tool-calls") throw new Error(`The agent was not done after ${maxSteps} steps, the most a run may take.`);
      if (result.finishReason !== "stop") throw new Error(`The model did not finish its answer (reason given: ${result.finishReason}).`);
      if (summary === null) throw new Error("The model ended without having written anything.");
    }
    store.finishAgentRun(runId, { summary: redact(summary ?? result.text) });
    return true;
  } catch (e) {
    // The run's error is shown to every user.
    store.finishAgentRun(runId, { error: signal.aborted ? String(signal.reason) : modelError(e, redact) || "unknown error" });
    return false;
  }
}
