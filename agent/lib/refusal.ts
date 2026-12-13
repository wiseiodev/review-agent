import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";
import { defineState, type StateHandle } from "eve/context";
import { logLine } from "./log";

type Model = ReturnType<typeof wrapLanguageModel>;
type CallOptions = Parameters<Model["doStream"]>[0];
type StreamResult = Awaited<ReturnType<Model["doStream"]>>;
export type ProviderOptions = NonNullable<CallOptions["providerOptions"]>;
type StreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

/** A turn whose model refused a call, and the fallback that ran the call. */
export interface Refusal {
  turnId: string;
  model: string;
  fallback: string;
}

// The session's latest refusal. It holds for its own turn only, so the next
// turn starts on the configured model again.
export const refusal = defineState<Refusal | null>(
  "review-agent.refusal",
  () => null,
);

export function turnRefusal(
  turnId: string,
  state: StateHandle<Refusal | null> = refusal,
): Refusal | null {
  const r = state.get();
  return r?.turnId === turnId ? r : null;
}

// The error codes of a refusal: OpenAI's cybersecurity refusal and its
// usage-policy refusal. In a stream the code is on the error part, as in
// sessions wrun_41M6HKTE4Y0GG8GMHVD5TZAHJS (cyber_policy) and
// wrun_41M9KV2CXZ0GWXHMXQAVPET3C0 (invalid_prompt). A refused request throws a
// Gateway error whose cause holds the Gateway's error body.
const REFUSAL_CODES: unknown[] = ["cyber_policy", "invalid_prompt"];

function refusalCode(error: unknown) {
  const e = error as {
    code?: unknown;
    cause?: { data?: { error?: { code?: unknown } } };
  } | null;
  return [e?.code, e?.cause?.data?.error?.code].find((code) =>
    REFUSAL_CODES.includes(code),
  );
}

// Bedrock returns each Terra reasoning item as a token that it signs with a key
// that it rotates, and each later call sends the token back. When Bedrock
// cannot verify a token, as in session wrun_41M7B1TXKB0GSVPHEEQGD9BY04, the
// Gateway gives this message.
function isStaleReasoning(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return (
    typeof message === "string" && message.includes("invalid encrypted view")
  );
}

// Bedrock does not say which token failed, so the call runs once more without
// any reasoning part. Its messages, tool calls, and tool results stay.
async function retryStaleReasoning<T>(
  turnId: string,
  modelId: string,
  params: CallOptions,
  call: (params: CallOptions) => PromiseLike<T>,
): Promise<T> {
  try {
    return await call(params);
  } catch (error) {
    if (!isStaleReasoning(error)) throw error;
    logLine("warn", "model.reasoning_rejected", {
      sessionId: params.providerOptions?.gateway?.sessionId ?? null,
      turnId,
      model: modelId,
    });
    return call({
      ...params,
      prompt: params.prompt.map((message) =>
        message.role === "assistant"
          ? {
              ...message,
              content: message.content.filter((p) => p.type !== "reasoning"),
            }
          : message,
      ),
    });
  }
}

// A model call that sends no output for this long has stalled, and Eve retries
// it. In production, 2,663 healthy Terra calls at medium and high
// reasoning took at most 54 seconds for the whole response, and 57 stalled
// calls stayed silent for 306 to 611 seconds.
const STALL_MS = 120_000;
// Extra-high reasoning has no production data, so it keeps Eve's own limit.
// The AI SDK starts Eve's timer only when doStream returns, so the wrapper
// applies each limit while it reads the response.
const EVE_STALL_MS = 600_000;

const isExtraHigh = (params: CallOptions) =>
  params.providerOptions?.openai?.reasoningEffort === "xhigh";

const stallLimit = (params: CallOptions) =>
  isExtraHigh(params) ? EVE_STALL_MS : STALL_MS;

// Terra can write whitespace until its output limit, which is 128,000 tokens.
// In about 2,900 other measured Terra calls, no call wrote more than 20,000
// tokens. Extra-high reasoning has no such data, so it keeps the model's limit.
const MAX_OUTPUT_TOKENS = 32_000;
const MAX_WHITESPACE_RUN = 2_000;

const limitOutput = (params: CallOptions): CallOptions =>
  isExtraHigh(params)
    ? params
    : { ...params, maxOutputTokens: MAX_OUTPUT_TOKENS };

type Runaway = { reason: "whitespace" | "length"; characters: number };

// Eve runs a call again on a retryable error. The log line holds no output.
function stopRunaway(
  turnId: string,
  modelId: string,
  params: CallOptions,
  runaway: Runaway,
) {
  logLine("warn", "model.runaway", {
    sessionId: params.providerOptions?.gateway?.sessionId ?? null,
    turnId,
    model: modelId,
    ...runaway,
  });
  const error = new Error("The model's output ran away.");
  return Object.assign(error, { isRetryable: true });
}

function runawayDetector(params: CallOptions) {
  const runs = new Map<string, number>();
  let characters = 0;
  return (part: StreamPart): Runaway | null => {
    if (part.type === "finish") {
      return part.finishReason.unified === "length" && !isExtraHigh(params)
        ? { reason: "length", characters }
        : null;
    }
    if (
      part.type !== "text-delta" &&
      part.type !== "reasoning-delta" &&
      part.type !== "tool-input-delta"
    )
      return null;
    characters += part.delta.length;
    if (part.type === "reasoning-delta") return null;
    const key = `${part.type}:${part.id}`;
    let run = runs.get(key) ?? 0;
    for (const char of part.delta) {
      run = /\s/.test(char) ? run + 1 : 0;
      if (run > MAX_WHITESPACE_RUN) return { reason: "whitespace", characters };
    }
    runs.set(key, run);
    return null;
  };
}

const writtenCharacters = (
  content: Awaited<ReturnType<Model["doGenerate"]>>["content"],
) =>
  content.reduce((sum, part) => {
    if (part.type === "tool-call") return sum + part.input.length;
    if (part.type === "text" || part.type === "reasoning")
      return sum + part.text.length;
    return sum;
  }, 0);

// The parts that restart the AI SDK's timer, as in its isOutputChunk.
function isOutput(part: StreamPart): boolean {
  switch (part.type) {
    case "text-delta":
    case "reasoning-delta":
    case "tool-input-delta":
      return part.delta.length > 0;
    case "file":
    case "reasoning-file":
    case "tool-call":
      return true;
    default:
      return false;
  }
}

// The work's result, or a retryable error at the deadline.
function beforeDeadline<T>(work: PromiseLike<T>, deadline: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("The model stopped responding.");
      reject(Object.assign(error, { isRetryable: true }));
    }, deadline - Date.now());
  });
  return Promise.race([work, stalled]).finally(() => clearTimeout(timer));
}

/**
 * Wraps one turn's model. A refused call runs on the fallback in the same
 * call, and every later call of the turn runs on the fallback with its
 * provider options. A call whose reasoning Bedrock rejects runs once more
 * without it. A call whose output stalls or runs away ends in a retryable
 * error.
 */
export function fallBackOnRefusal(options: {
  turnId: string;
  model: Model;
  fallback: Model;
  fallbackOptions: ProviderOptions;
  state?: StateHandle<Refusal | null>;
}): Model {
  const { turnId, model, fallback, fallbackOptions } = options;
  const state = options.state ?? refusal;
  // The log line holds no provider message, which can repeat the prompt.
  const refuse = (error: unknown, params: CallOptions) => {
    const code = refusalCode(error);
    if (!code) return false;
    logLine("warn", "model.refused", {
      sessionId: params.providerOptions?.gateway?.sessionId ?? null,
      turnId,
      model: model.modelId,
      code,
    });
    state.update(() => ({
      turnId,
      model: model.modelId,
      fallback: fallback.modelId,
    }));
    return true;
  };
  // Keeps the Gateway options that Eve added, such as the session ID, and
  // drops the refused model's OpenAI options.
  const onFallback = (params: CallOptions): CallOptions => ({
    ...params,
    providerOptions: {
      ...Object.fromEntries(
        Object.entries(params.providerOptions ?? {}).filter(
          ([key]) => key !== "openai",
        ),
      ),
      ...fallbackOptions,
      gateway: {
        ...params.providerOptions?.gateway,
        ...fallbackOptions.gateway,
      },
    },
  });
  const middleware: LanguageModelMiddleware = {
    async wrapGenerate({ params }) {
      if (!turnRefusal(turnId, state)) {
        try {
          const result = await retryStaleReasoning(
            turnId,
            model.modelId,
            limitOutput(params),
            (p) => model.doGenerate(p),
          );
          if (
            result.finishReason.unified === "length" &&
            !isExtraHigh(params)
          ) {
            throw stopRunaway(turnId, model.modelId, params, {
              reason: "length",
              characters: writtenCharacters(result.content),
            });
          }
          return result;
        } catch (error) {
          if (!refuse(error, params)) throw error;
        }
      }
      return fallback.doGenerate(onFallback(params));
    },
    // Reads the whole response before Eve sees a part, so a refusal at any
    // point switches the call. Eve never sees refused output, and the
    // fallback's stream does not depend on the refused connection.
    async wrapStream({ params }) {
      if (!turnRefusal(turnId, state)) {
        const limit = stallLimit(params);
        // Closes a request that never answers. A cancel of the turn still
        // reaches the request through Eve's signal.
        const stop = new AbortController();
        const abortSignal = params.abortSignal
          ? AbortSignal.any([params.abortSignal, stop.signal])
          : stop.signal;
        // Only model output restarts the limit, so a response that opens late
        // and stays silent still stops at the limit.
        let deadline = Date.now() + limit;
        let result: StreamResult | undefined;
        try {
          result = await beforeDeadline(
            retryStaleReasoning(
              turnId,
              model.modelId,
              limitOutput(params),
              (p) => model.doStream({ ...p, abortSignal }),
            ),
            deadline,
          );
        } catch (error) {
          stop.abort();
          if (!refuse(error, params)) throw error;
        }
        if (result) {
          const parts: StreamPart[] = [];
          let failure: { error: unknown } | null = null;
          const reader = result.stream.getReader();
          const detectRunaway = runawayDetector(params);
          try {
            for (;;) {
              const next = await beforeDeadline(reader.read(), deadline);
              if (next.done) break;
              if (
                next.value.type === "error" &&
                refuse(next.value.error, params)
              ) {
                // Closes the refused connection without waiting for it.
                reader.cancel().catch(() => {});
                return fallback.doStream(onFallback(params));
              }
              const runaway = detectRunaway(next.value);
              if (runaway) {
                // No part of the call reaches Eve, so the conversation never
                // holds its output.
                parts.length = 0;
                stop.abort();
                throw stopRunaway(turnId, model.modelId, params, runaway);
              }
              if (isOutput(next.value)) deadline = Date.now() + limit;
              parts.push(next.value);
            }
          } catch (error) {
            reader.cancel().catch(() => {});
            if (refuse(error, params))
              return fallback.doStream(onFallback(params));
            failure = { error };
          }
          // Any other error reaches Eve after the parts before it, as it did
          // without the wrapper. Eve's retry rule then applies as before.
          const stream = new ReadableStream<StreamPart>({
            pull(controller) {
              const part = parts.shift();
              if (part) controller.enqueue(part);
              else if (failure) controller.error(failure.error);
              else controller.close();
            },
          });
          return { ...result, stream };
        }
      }
      return fallback.doStream(onFallback(params));
    },
  };
  return wrapLanguageModel({ model, middleware });
}
