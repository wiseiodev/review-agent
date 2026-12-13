import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import SettingsPage from "../app/(admin)/settings/page";

const data = vi.hoisted(() => ({
  spentUsd: 10,
  pendingPricing: false,
  budget: 10 as number | null,
}));
vi.mock("../app/_lib/access", () => ({
  repoAccess: async () => ({
    repos: new Map([["acme/review-agent", "write"]]),
  }),
  writable: (repos: Map<string, string>) => [...repos.keys()],
}));
vi.mock("../app/_lib/actions", () => ({
  enrollRepo: async () => {},
  saveSettings: async () => {},
  startOpenReviews: async () => {},
}));
vi.mock("../app/_components/notice", () => ({ Notice: () => null }));
vi.mock("../app/_lib/open-reviews", async (original) => ({
  ...(await original<typeof import("../app/_lib/open-reviews")>()),
  unreviewedPulls: async () => [{}],
}));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  monthlySpend: async () => ({
    spentUsd: data.spentUsd,
    pendingPricing: data.pendingPricing,
  }),
}));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: async () => [
            {
              repo: "acme/review-agent",
              enabled: true,
              cliServiceProjects: [],
              gateMode: "advisory",
              monthlyBudgetUsd: data.budget,
              triggerPolicy: "every_push",
              blockSeverity: "high",
              findingThreadLimit: 3,
              gptRoute: "terra",
              sandboxVcpus: 4,
              nodeVersion: "24.22.1",
              packageManager: "pnpm@11.24.0",
            },
          ],
        }),
      }),
    }),
  }),
}));
beforeEach(() => {
  data.spentUsd = 10;
  data.pendingPricing = false;
  data.budget = 10;
});

it("shows combined PR and CLI spending and blocks the same spent budget as admission", async () => {
  const html = renderToStaticMarkup(
    await SettingsPage({ searchParams: Promise.resolve({}) }),
  );
  expect(html).toContain("$10.00");
  expect(html).toContain("spent on PR and CLI reviews");
  expect(html).toContain("review budget for this repository is spent");
  expect(html).not.toContain("Start 1 review");
});

it("explains unpriced usage and holds reviews only when a monthly budget exists", async () => {
  data.spentUsd = 0;
  data.pendingPricing = true;
  const render = async () =>
    renderToStaticMarkup(
      await SettingsPage({ searchParams: Promise.resolve({}) }),
    );
  expect(await render()).toContain("Additional usage is awaiting pricing");
  expect(await render()).not.toContain("Start 1 review");
  data.budget = null;
  expect(await render()).toContain("Start 1 review");
});

it("offers each GPT route and no AI provider choice", async () => {
  const html = renderToStaticMarkup(
    await SettingsPage({ searchParams: Promise.resolve({}) }),
  );
  expect(html).toContain(
    '<option value="terra" selected="">GPT-6.1 Terra</option><option value="sol">GPT-6.2 Sol</option><option value="astra">GPT-6.2 Astra</option><option value="luna">GPT-6 Luna</option>',
  );
  expect(html).not.toContain("providerRoute");
});
