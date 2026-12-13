import {
  createGateway,
  generateText,
  type ModelMessage,
  simulateReadableStream,
  streamText,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { StateHandle } from "eve/context";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { fallBackOnRefusal, type Refusal } from "../agent/lib/refusal";

type Model = Parameters<typeof fallBackOnRefusal>[0]["model"];
type Part =
  Awaited<ReturnType<Model["doStream"]>>["stream"] extends ReadableStream<
    infer P
  >
    ? P
    : never;

const message =
  "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";

// The stream error part that OpenAI sent in session
// wrun_41M6HKTE4Y0GG8GMHVD5TZAHJS, with its message shortened.
const refusalError = {
  message,
  type: "invalid_request",
  code: "cyber_policy",
  statusCode: 400,
  isRetryable: false,
  data: {
    type: "error",
    sequence_number: 3,
    error: {
      type: "invalid_request",
      code: "cyber_policy",
      message,
      param: null,
    },
  },
};

// The stream error part that reached the wrapper in session
// wrun_41M9KV2CXZ0GWXHMXQAVPET3C0, as the production log records it.
const policyMessage =
  "Your request was flagged as potentially violating our usage policy. Please try again with a different prompt.";
const invalidPromptError = {
  message: policyMessage,
  type: "response.failed",
  code: "invalid_prompt",
  statusCode: 400,
  isRetryable: false,
  data: {
    type: "response.failed",
    sequence_number: 2,
    response: {
      error: { code: "invalid_prompt", message: policyMessage },
      incomplete_details: null,
      service_tier: "default",
    },
  },
};

const refusals = [
  { code: "cyber_policy", error: refusalError },
  { code: "invalid_prompt", error: invalidPromptError },
];

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};

function mock(modelId: string, parts: () => Part[]) {
  return new MockLanguageModelV4({
    provider: "gateway",
    modelId,
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: parts(),
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  });
}

// A Terra stream that fails before any output, as OpenAI's refusal did.
const terraFailing = (error: unknown) =>
  mock("openai/gpt-6.1-terra", () => [
    { type: "stream-start", warnings: [] },
    { type: "response-metadata", id: "resp_terra" },
    { type: "reasoning-start", id: "r" },
    { type: "error", error },
  ]);

const claude = () =>
  mock("anthropic/claude-sonnet-5.5", () => [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", delta: "Reviewed on Claude" },
    { type: "text-end", id: "t" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ]);

function memory(initial: Refusal | null = null): StateHandle<Refusal | null> {
  let value = initial;
  return {
    get: () => value,
    update: (fn) => {
      value = fn(value);
    },
  };
}

// One model call as Eve's tool loop makes it, with the Gateway session ID
// that Eve adds.
async function call(model: Model) {
  const result = streamText({
    model,
    prompt: "Review the pull request.",
    providerOptions: {
      gateway: { sessionId: "wrun_test" },
      openai: { reasoningEffort: "high" },
    },
    onError: () => {},
  });
  const parts = [];
  for await (const part of result.fullStream) parts.push(part);
  const error = parts.find((part) => part.type === "error");
  return {
    text: await result.text,
    types: parts.map((part) => part.type),
    error: error?.error,
  };
}

describe("fallBackOnRefusal", () => {
  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const logged = () =>
    warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  const refused = (code: string, sessionId: string | null) => ({
    event: "model.refused",
    sessionId,
    turnId: "turn_4",
    model: "openai/gpt-6.1-terra",
    code,
  });

  it.each(refusals)(
    "runs a Terra call that fails with $code before output on Claude",
    async ({ code, error }) => {
      const terra = terraFailing(error);
      const sonnet = claude();
      const state = memory();
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: terra,
        fallback: sonnet,
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state,
      });

      // Terra's parts before the refusal, such as its reasoning start, never
      // reach Eve.
      const switched = await call(model);
      expect(switched).toMatchObject({
        text: "Reviewed on Claude",
        error: undefined,
      });
      expect(switched.types).not.toContain("reasoning-start");
      expect(sonnet.doStreamCalls[0]?.providerOptions).toEqual({
        gateway: { sessionId: "wrun_test", only: ["bedrock"] },
      });
      expect(state.get()).toEqual({
        turnId: "turn_4",
        model: "openai/gpt-6.1-terra",
        fallback: "anthropic/claude-sonnet-5.5",
      });

      await call(model);
      expect(terra.doStreamCalls).toHaveLength(1);
      expect(sonnet.doStreamCalls).toHaveLength(2);
      expect(logged()).toEqual([refused(code, "wrun_test")]);
    },
  );

  it("runs a Terra call refused after output on Claude and closes Terra", async () => {
    let closed = false;
    // Terra streams output, refuses, and then keeps its connection open.
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doStream: async () => ({
        stream: new ReadableStream<Part>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "Part" });
            controller.enqueue({ type: "error", error: refusalError });
          },
          cancel() {
            closed = true;
          },
        }),
      }),
    });
    const sonnet = claude();
    const state = memory();
    const model = fallBackOnRefusal({
      turnId: "turn_4",
      model: terra,
      fallback: sonnet,
      fallbackOptions: { gateway: { only: ["bedrock"] } },
      state,
    });

    expect(await call(model)).toMatchObject({
      text: "Reviewed on Claude",
      error: undefined,
    });
    expect(closed).toBe(true);
    expect(state.get()?.fallback).toBe("anthropic/claude-sonnet-5.5");
  });

  it("passes a broken Terra stream to Eve after its output", async () => {
    const parts: Part[] = [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Part" },
    ];
    // Terra's connection breaks after its output.
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doStream: async () => ({
        stream: new ReadableStream<Part>({
          pull(controller) {
            const part = parts.shift();
            if (part) controller.enqueue(part);
            else controller.error(new TypeError("terminated"));
          },
        }),
      }),
    });
    const sonnet = claude();
    const model = fallBackOnRefusal({
      turnId: "turn_4",
      model: terra,
      fallback: sonnet,
      fallbackOptions: { gateway: { only: ["bedrock"] } },
      state: memory(),
    });

    // As without the wrapper, Eve gets Terra's output and then the error.
    const result = streamText({ model, prompt: "Review the pull request." });
    const types: string[] = [];
    const read = async () => {
      for await (const part of result.fullStream) types.push(part.type);
    };
    await expect(read()).rejects.toThrow("terminated");
    expect(types).toContain("text-delta");
    expect(sonnet.doStreamCalls).toHaveLength(0);
  });

  describe("with the stall limit", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // A Terra stream that sends each part at its minute, and then stays open
    // unless a finish part closes it.
    function timed(
      parts: [minute: number, part: Part][],
      reasoningEffort = "high",
    ) {
      const stream = { closed: false };
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: new MockLanguageModelV4({
          provider: "gateway",
          modelId: "openai/gpt-6.1-terra",
          doStream: async () => ({
            stream: new ReadableStream<Part>({
              start(controller) {
                for (const [minute, part] of parts) {
                  setTimeout(() => {
                    controller.enqueue(part);
                    if (part.type === "finish") controller.close();
                  }, minute * 60_000);
                }
              },
              cancel() {
                stream.closed = true;
              },
            }),
          }),
        }),
        fallback: claude(),
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state: memory(),
      });
      const result = streamText({
        model,
        prompt: "Review the pull request.",
        providerOptions: { openai: { reasoningEffort } },
      });
      const read = (async () => {
        for await (const _ of result.fullStream);
        return result.text;
      })();
      read.catch(() => {});
      return { stream, read };
    }

    const reply = (minutes: [number, number, number]): [number, Part][] => [
      [0, { type: "stream-start", warnings: [] }],
      [0, { type: "text-start", id: "t" }],
      [minutes[0], { type: "text-delta", id: "t", delta: "Reviewed " }],
      [minutes[1], { type: "text-delta", id: "t", delta: "on Terra" }],
      [minutes[2], { type: "text-end", id: "t" }],
      [
        minutes[2],
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage,
        },
      ],
    ];

    it("stops a Terra stream whose parts hold no output for 2 minutes", async () => {
      const { stream, read } = timed([
        [0, { type: "stream-start", warnings: [] }],
        [1, { type: "response-metadata", id: "resp_terra" }],
      ]);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(stream.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      // Eve retries an error marked retryable, as it does for its own stall.
      await expect(read).rejects.toMatchObject({ isRetryable: true });
      expect(stream.closed).toBe(true);
    });

    it("counts the wait for the response toward the 2 minutes", async () => {
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: new MockLanguageModelV4({
          provider: "gateway",
          modelId: "openai/gpt-6.1-terra",
          doStream: () =>
            new Promise((resolve) => {
              setTimeout(
                () => resolve({ stream: new ReadableStream<Part>() }),
                90_000,
              );
            }),
        }),
        fallback: claude(),
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state: memory(),
      });
      const opened = Promise.resolve(model.doStream({ prompt: [] }));
      const settled = vi.fn();
      opened.then(settled, settled);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      const { stream } = await opened;
      await expect(stream.getReader().read()).rejects.toMatchObject({
        isRetryable: true,
      });
    });

    it("keeps a Terra stream whose output comes within each 2 minutes", async () => {
      const { read } = timed(reply([1.5, 3, 4]));
      await vi.advanceTimersByTimeAsync(4 * 60_000);
      await expect(read).resolves.toBe("Reviewed on Terra");
    });

    it("gives extra-high reasoning Eve's 10-minute limit", async () => {
      const { read } = timed(reply([6, 12, 13]), "xhigh");
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      await expect(read).resolves.toBe("Reviewed on Terra");
    });

    it("aborts a Terra request that never answers, and passes on a cancel", async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: new MockLanguageModelV4({
          provider: "gateway",
          modelId: "openai/gpt-6.1-terra",
          doStream: (options) => {
            signals.push(options.abortSignal);
            return new Promise(() => {});
          },
        }),
        fallback: claude(),
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state: memory(),
      });
      const cancel = new AbortController();
      const first = Promise.resolve(
        model.doStream({ prompt: [], abortSignal: cancel.signal }),
      );
      first.catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      cancel.abort();
      expect(signals[0]?.aborted).toBe(true);

      // Eve reads fullStream, so this error must reach it there with its
      // retryable flag, also when no stream exists yet.
      const result = streamText({ model, prompt: "Review the pull request." });
      const errors: unknown[] = [];
      const second = (async () => {
        for await (const part of result.fullStream) {
          if (part.type === "error") errors.push(part.error);
        }
      })();
      await vi.advanceTimersByTimeAsync(120_000);
      await second;
      expect(errors).toMatchObject([{ isRetryable: true }]);
      expect(signals[1]?.aborted).toBe(true);
    });
  });

  describe("with a runaway call", () => {
    const finish = (reason: "tool-calls" | "length"): Part => ({
      type: "finish",
      finishReason: { unified: reason, raw: reason },
      usage,
    });
    const toolInput = (...deltas: string[]): Part[] => [
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id: "call_1", toolName: "bash" },
      ...deltas.map(
        (delta): Part => ({ type: "tool-input-delta", id: "call_1", delta }),
      ),
    ];
    const text = (...deltas: string[]): Part[] => [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      ...deltas.map((delta): Part => ({ type: "text-delta", id: "t", delta })),
    ];
    const spaces = (count: number) => " ".repeat(count);

    async function run(parts: Part[], reasoningEffort = "high") {
      const stream = { closed: false };
      const terra = new MockLanguageModelV4({
        provider: "gateway",
        modelId: "openai/gpt-6.1-terra",
        doStream: async () => ({
          stream: new ReadableStream<Part>({
            start(controller) {
              for (const part of parts) controller.enqueue(part);
              if (parts.at(-1)?.type === "finish") controller.close();
            },
            cancel() {
              stream.closed = true;
            },
          }),
        }),
      });
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: terra,
        fallback: claude(),
        fallbackOptions: {},
        state: memory(),
      });
      const result = streamText({
        model,
        prompt: "Review the pull request.",
        providerOptions: {
          gateway: { sessionId: "wrun_test" },
          openai: { reasoningEffort },
        },
        onError: () => {},
      });
      let input = "";
      const types: string[] = [];
      let error: unknown;
      try {
        for await (const part of result.fullStream) {
          types.push(part.type);
          if (part.type === "tool-input-delta") input += part.delta;
          if (part.type === "error") error = part.error;
        }
      } catch (thrown) {
        error = thrown;
      }
      const sent = terra.doStreamCalls[0];
      return { stream, sent, input, types, error };
    }

    const stopped = (reason: string, characters: number) => ({
      event: "model.runaway",
      sessionId: "wrun_test",
      turnId: "turn_4",
      model: "openai/gpt-6.1-terra",
      reason,
      characters,
    });

    it.each([
      ["inside one part", toolInput('{"command":"', spaces(2001)), 2013],
      [
        "across parts",
        toolInput('{"command":"', ...Array(5).fill(spaces(500))),
        2512,
      ],
      ["in its text", text("Done.", spaces(1000), spaces(1001)), 2006],
    ])("stops whitespace %s", async (_, parts, characters) => {
      const call = await run(parts);
      // Eve retries an error marked retryable, as it does for a stall.
      expect(call.error).toMatchObject({ isRetryable: true });
      expect(call.types.filter((type) => /^(text|tool)-/.test(type))).toEqual(
        [],
      );
      expect(call.stream.closed).toBe(true);
      expect(call.sent?.abortSignal?.aborted).toBe(true);
      expect(logged()).toEqual([stopped("whitespace", characters)]);
    });

    it("stops a call that ends at its output limit of 32,000 tokens", async () => {
      const call = await run([...toolInput('{"command":'), finish("length")]);
      expect(call.sent?.maxOutputTokens).toBe(32_000);
      expect(call.error).toMatchObject({ isRetryable: true });
      expect(call.types).not.toContain("tool-input-delta");
      expect(logged()).toEqual([stopped("length", 11)]);
    });

    it("keeps the model's own limit at extra-high reasoning", async () => {
      const long = await run(
        [...text("A long answer"), finish("length")],
        "xhigh",
      );
      expect(long.sent?.maxOutputTokens).toBeUndefined();
      expect(long.error).toBeUndefined();
      expect(long.types).toContain("text-delta");

      const runaway = await run(toolInput(spaces(2001)), "xhigh");
      expect(runaway.error).toMatchObject({ isRetryable: true });
    });

    it("passes a long tool input with indentation unchanged", async () => {
      const file = 'it("adds", () => {\n\n\t\texpect(1 + 1).toBe(2);\n});\n\n';
      const input = JSON.stringify({
        content: file.repeat(200),
        padding: spaces(2000),
      });
      const deltas = input.match(/[\s\S]{1,500}/g) ?? [];
      const call = await run([...toolInput(...deltas), finish("tool-calls")]);
      expect(call.error).toBeUndefined();
      expect(call.input).toBe(input);
      expect(logged()).toEqual([]);
    });

    it("stops a generate call that ends at its output limit", async () => {
      const terra = new MockLanguageModelV4({
        provider: "gateway",
        modelId: "openai/gpt-6.1-terra",
        doGenerate: {
          content: [{ type: "text", text: "A summary that never ends" }],
          finishReason: { unified: "length", raw: "length" },
          usage,
          warnings: [],
        },
      });
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: terra,
        fallback: claude(),
        fallbackOptions: {},
        state: memory(),
      });
      await expect(
        generateText({ model, prompt: "Summarize.", maxRetries: 0 }),
      ).rejects.toMatchObject({ isRetryable: true });
      expect(terra.doGenerateCalls[0]?.maxOutputTokens).toBe(32_000);
      expect(logged()).toEqual([{ ...stopped("length", 25), sessionId: null }]);
    });
  });

  it.each(refusals)(
    "runs a request refused with $code on Claude at once",
    async ({ code }) => {
      // The Gateway's HTTP 400 body for a refused request.
      const terra = createGateway({
        apiKey: "test",
        fetch: async () =>
          Response.json(
            {
              error: {
                message,
                type: "invalid_request",
                code,
                param: null,
              },
            },
            { status: 400 },
          ),
      }).languageModel("openai/gpt-6.1-terra");
      const sonnet = new MockLanguageModelV4({
        provider: "gateway",
        modelId: "anthropic/claude-sonnet-5.5",
        doGenerate: {
          content: [{ type: "text", text: "Summary from Claude" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage,
          warnings: [],
        },
      });
      const state = memory();
      const model = fallBackOnRefusal({
        turnId: "turn_4",
        model: terra,
        fallback: sonnet,
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state,
      });

      const { text } = await generateText({
        model,
        prompt: "Summarize the conversation.",
        providerOptions: { openai: { reasoningEffort: "high" } },
        maxRetries: 0,
      });
      expect(text).toBe("Summary from Claude");
      expect(logged()).toEqual([refused(code, null)]);
      expect(sonnet.doGenerateCalls[0]?.providerOptions).toEqual({
        gateway: { only: ["bedrock"] },
      });
      expect(state.get()).toEqual({
        turnId: "turn_4",
        model: "openai/gpt-6.1-terra",
        fallback: "anthropic/claude-sonnet-5.5",
      });

      const stream = claude();
      const streamed = fallBackOnRefusal({
        turnId: "turn_4",
        model: terra,
        fallback: stream,
        fallbackOptions: {},
        state: memory(),
      });
      expect((await call(streamed)).text).toBe("Reviewed on Claude");
      expect(logged().at(-1)).toEqual(refused(code, "wrun_test"));
    },
  );

  it("leaves every other model error as it is", async () => {
    const terra = terraFailing({
      ...refusalError,
      code: "context_length_exceeded",
    });
    const sonnet = claude();
    const state = memory();
    const model = fallBackOnRefusal({
      turnId: "turn_4",
      model: terra,
      fallback: sonnet,
      fallbackOptions: { gateway: { only: ["bedrock"] } },
      state,
    });

    const failed = await call(model);
    expect(failed.error).toMatchObject({
      code: "context_length_exceeded",
      isRetryable: false,
    });
    expect(state.get()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    await call(model);
    expect(terra.doStreamCalls).toHaveLength(2);
    expect(sonnet.doStreamCalls).toHaveLength(0);
  });

  it("keeps a refusal to its own turn", async () => {
    const terra = mock("openai/gpt-6.1-terra", () => [
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "Reviewed on Terra" },
      { type: "text-end", id: "t" },
      { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
    ]);
    const sonnet = claude();
    const model = fallBackOnRefusal({
      turnId: "turn_5",
      model: terra,
      fallback: sonnet,
      fallbackOptions: { gateway: { only: ["bedrock"] } },
      state: memory({
        turnId: "turn_4",
        model: "openai/gpt-6.1-terra",
        fallback: "anthropic/claude-sonnet-5.5",
      }),
    });

    expect((await call(model)).text).toBe("Reviewed on Terra");
    expect(sonnet.doStreamCalls).toHaveLength(0);
  });
});

describe("fallBackOnRefusal with a rejected reasoning token", () => {
  // The Gateway's HTTP 400 body in session wrun_41M7B1TXKB0GSVPHEEQGD9BY04,
  // without its routing metadata.
  const rejectedBody = {
    error: {
      message: "invalid encrypted view",
      type: "AI_APICallError",
      param: {
        error: "invalid encrypted view",
        statusCode: 400,
        name: "AI_APICallError",
        message: "invalid encrypted view",
        isRetryable: false,
        type: "AI_APICallError",
      },
    },
  };

  // Terra on Bedrock through the Gateway, which answers each request with
  // this body.
  const bedrock = (body: unknown) =>
    createGateway({
      apiKey: "test",
      fetch: async () => Response.json(body, { status: 400 }),
    }).languageModel("openai/gpt-6.1-terra");

  // A review's history: Terra's reasoning token, its tool call, and the
  // tool's result.
  const history: ModelMessage[] = [
    { role: "user", content: "Review the pull request." },
    {
      role: "assistant",
      content: [
        {
          type: "reasoning",
          text: "Reading the diff",
          providerOptions: {
            openai: { itemId: "rs_1", reasoningEncryptedContent: "rsn_x" },
          },
        },
        {
          type: "tool-call",
          toolCallId: "call_1",
          toolName: "bash",
          input: { command: "git diff" },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "bash",
          output: { type: "text", value: "diff" },
        },
      ],
    },
  ];

  const partTypes = (prompt: { content: unknown }[] | undefined) =>
    (prompt ?? []).flatMap(({ content }) =>
      Array.isArray(content)
        ? content.map((p: { type: string }) => p.type)
        : [],
    );

  function wrap(model: Model) {
    const sonnet = claude();
    return {
      sonnet,
      model: fallBackOnRefusal({
        turnId: "turn_4",
        model,
        fallback: sonnet,
        fallbackOptions: { gateway: { only: ["bedrock"] } },
        state: memory(),
      }),
    };
  }

  async function review(model: Model) {
    const result = streamText({
      model,
      messages: history,
      providerOptions: { gateway: { sessionId: "wrun_test" } },
      maxRetries: 0,
      onError: () => {},
    });
    let text = "";
    const errors: unknown[] = [];
    for await (const part of result.fullStream) {
      if (part.type === "text-delta") text += part.text;
      if (part.type === "error") errors.push(part.error);
    }
    return { text, errors };
  }

  let warn: MockInstance<typeof console.warn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runs a rejected stream call once more without its reasoning", async () => {
    const rejected = bedrock(rejectedBody);
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doStream: async (options) =>
        terra.doStreamCalls.length === 1
          ? rejected.doStream(options)
          : claude().doStream(options),
    });
    const { model, sonnet } = wrap(terra);

    expect(await review(model)).toEqual({
      text: "Reviewed on Claude",
      errors: [],
    });
    expect(terra.doStreamCalls).toHaveLength(2);
    expect(partTypes(terra.doStreamCalls[0]?.prompt)).toContain("reasoning");
    expect(partTypes(terra.doStreamCalls[1]?.prompt)).toEqual([
      "text",
      "tool-call",
      "tool-result",
    ]);
    expect(sonnet.doStreamCalls).toHaveLength(0);
    expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      {
        event: "model.reasoning_rejected",
        sessionId: "wrun_test",
        turnId: "turn_4",
        model: "openai/gpt-6.1-terra",
      },
    ]);
  });

  it("passes a second rejection to Eve", async () => {
    const rejected = bedrock(rejectedBody);
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doStream: (options) => rejected.doStream(options),
    });
    const { model, sonnet } = wrap(terra);

    const { errors } = await review(model);
    expect(errors).toMatchObject([{ message: "invalid encrypted view" }]);
    expect(terra.doStreamCalls).toHaveLength(2);
    expect(sonnet.doStreamCalls).toHaveLength(0);
  });

  it("passes every other rejected request to Eve without a retry", async () => {
    const rejected = bedrock({
      error: {
        message: "Your input exceeds the context window of this model.",
        type: "invalid_request_error",
      },
    });
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doStream: (options) => rejected.doStream(options),
    });
    const { model } = wrap(terra);

    const { errors } = await review(model);
    expect(errors).toMatchObject([
      { message: "Your input exceeds the context window of this model." },
    ]);
    expect(terra.doStreamCalls).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("runs a rejected generate call once more without its reasoning", async () => {
    const rejected = bedrock(rejectedBody);
    const terra = new MockLanguageModelV4({
      provider: "gateway",
      modelId: "openai/gpt-6.1-terra",
      doGenerate: async (options) =>
        terra.doGenerateCalls.length === 1
          ? rejected.doGenerate(options)
          : {
              content: [{ type: "text", text: "Summary from Terra" }],
              finishReason: { unified: "stop", raw: "stop" },
              usage,
              warnings: [],
            },
    });
    const { model } = wrap(terra);

    const { text } = await generateText({
      model,
      messages: history,
      maxRetries: 0,
    });
    expect(text).toBe("Summary from Terra");
    expect(partTypes(terra.doGenerateCalls[1]?.prompt)).not.toContain(
      "reasoning",
    );
  });
});
