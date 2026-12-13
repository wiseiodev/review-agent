import { beforeEach, describe, expect, it, vi } from "vitest";
import { auditEvents } from "../agent/lib/db/schema";
import { OPEN_REVIEW_ACTION } from "../agent/lib/settings";
import { startOpenReviews } from "../app/_lib/actions";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  repoPermission: vi.fn(),
  openPulls: vi.fn(),
  headReviewed: vi.fn(),
  readGate: vi.fn(),
  headTaken: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  repoPermission: mocks.repoPermission,
  openPulls: mocks.openPulls,
}));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  headReviewed: mocks.headReviewed,
  readGate: mocks.readGate,
}));
vi.mock("../agent/lib/publish", async (original) => ({
  ...(await original<typeof import("../agent/lib/publish")>()),
  headTaken: mocks.headTaken,
}));
vi.mock("@vercel/oidc", () => ({
  getVercelOidcToken: async () => "oidc-token",
}));
vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({ host: "reviews.example.com", "x-forwarded-proto": "https" }),
}));
vi.mock("../app/_lib/user", () => ({ requireUser: async () => "robin" }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    const query = new URL(url, "http://admin").searchParams;
    throw new Error([...query].map(([k, v]) => `${k}=${v}`).join("&"));
  },
}));

const repo = "acme/sre-agent";
const pull = (number: number) => ({
  number,
  title: `PR ${number}`,
  head: { sha: `${number}`.repeat(40) },
  base: { repo: { id: 3, full_name: repo } },
});

const inserts: { table: unknown; values: Record<string, unknown> }[] = [];

const start = (name = repo) => {
  const form = new FormData();
  form.set("repo", name);
  return startOpenReviews(form);
};

// The channel's answer to a delivery.
const answer = (review: string) => new Response(JSON.stringify({ review }));

beforeEach(() => {
  inserts.length = 0;
  mocks.getDb.mockReset().mockReturnValue({
    insert: (table: unknown) => ({
      values: async (values: Record<string, unknown>) => {
        inserts.push({ table, values });
      },
    }),
  });
  mocks.repoPermission.mockReset().mockResolvedValue("write");
  mocks.openPulls.mockReset().mockResolvedValue([pull(1), pull(2), pull(3)]);
  mocks.headReviewed.mockReset().mockResolvedValue(false);
  mocks.readGate.mockReset().mockResolvedValue({ skip: null });
  mocks.headTaken.mockReset().mockResolvedValue(false);
  mocks.fetch.mockReset().mockImplementation(async () => answer("started"));
  vi.stubGlobal("fetch", mocks.fetch);
});

describe("startOpenReviews", () => {
  it("sends one delivery for each open PR without a review, and records who and how many", async () => {
    // PR 2's head has a review, and PR 3's review waits to start.
    mocks.headReviewed.mockImplementation(
      async (_repo: string, pr: number) => pr === 2,
    );
    mocks.headTaken.mockImplementation(
      async (_repo: string, head: string) => head === pull(3).head.sha,
    );

    await expect(start()).rejects.toThrow(
      `notice=Started 1 review of open PRs of ${repo}.`,
    );

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = mocks.fetch.mock.calls[0];
    expect(url).toBe("https://reviews.example.com/eve/v1/github");
    expect(init.headers).toMatchObject({
      authorization: "Bearer oidc-token",
      "x-github-event": "pull_request",
    });
    expect(JSON.parse(init.body)).toEqual({
      action: OPEN_REVIEW_ACTION,
      pull_request: pull(1),
      repository: pull(1).base.repo,
      sender: { login: "robin", type: "User" },
    });
    expect(inserts).toEqual([
      {
        table: auditEvents,
        values: {
          actor: "robin",
          action: "reviews.start_open",
          target: repo,
          after: { started: 1, pullRequests: [1] },
        },
      },
    ]);
  });

  it("starts no review on a second use, and writes no audit event", async () => {
    mocks.headReviewed.mockResolvedValue(true);

    await expect(start()).rejects.toThrow(
      `notice=No open PR of ${repo} needs a review.`,
    );

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(inserts).toEqual([]);
  });

  it("counts no review for a head that another use took first", async () => {
    mocks.fetch.mockImplementation(async () => answer("taken"));

    await expect(start()).rejects.toThrow(
      `notice=No open PR of ${repo} needs a review.`,
    );

    expect(inserts).toEqual([]);
  });

  it.each([
    ["off", "error=Reviews are off for this repository"],
    ["paused", "error=Reviews are paused for this repository"],
    ["budget", "error=This month's review budget for this repository is spent"],
  ])(
    "starts no review when the setting is %s, and says why",
    async (skip, message) => {
      mocks.readGate.mockResolvedValue({ skip });

      await expect(start()).rejects.toThrow(message);

      expect(mocks.openPulls).not.toHaveBeenCalled();
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(inserts).toEqual([]);
    },
  );

  it("starts nothing for a person without write access", async () => {
    mocks.repoPermission.mockResolvedValue("read");

    await expect(start()).rejects.toThrow(
      `error=You need write access to ${repo} on GitHub to change it here.`,
    );

    expect(mocks.readGate).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("counts only the reviews that the channel sent", async () => {
    mocks.fetch
      .mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(answer("unstarted"))
      .mockResolvedValueOnce(answer("started"));

    await expect(start()).rejects.toThrow(
      /notice=Started 1 review .* Could not start 2 reviews\./,
    );

    expect(inserts[0].values.after).toEqual({
      started: 1,
      pullRequests: [3],
    });
  });

  it("reports an error and writes no audit event when no review starts", async () => {
    mocks.fetch.mockImplementation(async () => answer("unstarted"));

    await expect(start()).rejects.toThrow("error=Could not start 3 reviews.");

    expect(inserts).toEqual([]);
  });

  it("reports an error when GitHub cannot list the open PRs", async () => {
    mocks.openPulls.mockRejectedValue(new Error("502"));

    await expect(start()).rejects.toThrow(
      `error=Could not start the reviews of ${repo}.`,
    );
    expect(inserts).toEqual([]);
  });
});
