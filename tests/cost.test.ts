import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("retries a successful catalog that omitted a billed model and then prices saved usage", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: [] }))
    .mockResolvedValueOnce(
      Response.json({
        data: [
          { id: "example/model", pricing: { input: "0.01", output: "0.02" } },
        ],
      }),
    );
  vi.stubGlobal("fetch", fetch);
  const { usageCost } = await import("../agent/lib/cost");
  const usage = {
    step: {
      model: "example/model",
      usage: { inputTokens: 10, outputTokens: 5 },
    },
  };
  expect(await usageCost(usage)).toBeNull();
  expect(await usageCost(usage)).toBeCloseTo(0.2);
  expect(await usageCost(usage)).toBeCloseTo(0.2);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("bills a BYOK call at its upstream cost and any other call at its total cost", async () => {
  const { gateway } = await import("ai");
  vi.spyOn(gateway, "getGenerationInfo").mockImplementation(
    async ({ id }) =>
      (id === "bedrock"
        ? { isByok: true, upstreamInferenceCost: 0.4, totalCost: 0 }
        : {
            isByok: false,
            upstreamInferenceCost: 0,
            totalCost: 0.25,
          }) as Awaited<ReturnType<typeof gateway.getGenerationInfo>>,
  );
  const { upstreamCost } = await import("../agent/lib/cost");
  expect(await upstreamCost(["bedrock", "openai"])).toBeCloseTo(0.65);
});
