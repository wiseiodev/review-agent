import { beforeEach, expect, it, vi } from "vitest";
import { openReviewSandbox, stopSandbox } from "../agent/lib/sandbox";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  reviewProfile: vi.fn(),
  githubJson: vi.fn(),
}));
vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  githubJson: mocks.githubJson,
}));
// One in-memory slot per state, as Eve keeps one per session.
vi.mock("eve/context", () => ({
  defineState: (_name: string, initial: () => unknown) => {
    let value = initial();
    return {
      get: () => value,
      update: (fn: (v: unknown) => unknown) => {
        value = fn(value);
      },
    };
  },
}));
vi.mock("@vercel/sandbox", () => ({ Sandbox: { get: mocks.get } }));
vi.mock("../agent/sandbox", () => ({ environment: {} }));
vi.mock("../agent/lib/settings", () => ({
  reviewProfile: mocks.reviewProfile,
}));

const REPO = "acme/shop";
const PROFILE = {
  sandboxVcpus: 4,
  nodeVersion: "24.22.1",
  packageManager: "pnpm@11.18.0",
  installCommand: "pnpm install --frozen-lockfile",
  testCommand: null,
};

// Vercel's view of a sandbox whose VM ran no install.
const vercel = (vcpus: number, update = vi.fn()) => ({
  vcpus,
  update,
  timeout: 1_800_000,
  currentSession: () => ({ timeout: 1_800_000 }),
});

function session(kind: string, turnId: string, calls: string[] = []) {
  let stops = 0;
  const handles = [1, 2].map((n) => ({
    name: "eve-sbx-test",
    n,
    stop: vi.fn(async () => {
      stops += 1;
      calls.push(`stop ${n}`);
    }),
    delete: vi.fn(async () => {
      calls.push(`delete ${n}`);
    }),
  }));
  const getSandbox = vi.fn(async () => {
    calls.push("open");
    return handles[Math.min(stops, 1)];
  });
  const ctx = {
    channel: { kind },
    session: { id: "wrun_test", turn: { id: turnId } },
    getSandbox,
  } as never;
  return { ctx, getSandbox, handles };
}

beforeEach(() => {
  mocks.get.mockReset();
  mocks.reviewProfile.mockReset().mockResolvedValue(PROFILE);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

it("stops the sandbox at the end of a GitHub turn, which Eve's checkout opened", async () => {
  const { ctx, handles } = session("channel:github", "turn_github");
  await stopSandbox(ctx, "turn_github");
  expect(handles[0].stop).toHaveBeenCalledOnce();
});

it("deletes the sandbox at the end of a reply on a closed PR, named by the session's auth", async () => {
  mocks.githubJson.mockResolvedValue({ state: "closed" });
  const { handles, getSandbox } = session("channel:github", "turn_closed");
  const ctx = {
    channel: {
      kind: "channel:github",
      continuationToken: "github:repo:3:pull:7:review-comment:9",
    },
    session: {
      id: "wrun_test",
      turn: { id: "turn_closed" },
      auth: {
        current: { attributes: { repository: "acme/web", repository_id: "3" } },
      },
    },
    getSandbox,
  } as never;
  await stopSandbox(ctx, "turn_closed");
  expect(mocks.githubJson).toHaveBeenCalledWith("/repos/acme/web/pulls/7");
  expect(handles[0].delete).toHaveBeenCalledOnce();
  expect(handles[0].stop).not.toHaveBeenCalled();
});

it("opens no sandbox at the end of an API turn that did not open one", async () => {
  const { ctx, getSandbox } = session("http", "turn_linear");
  await stopSandbox(ctx, "turn_linear");
  expect(getSandbox).not.toHaveBeenCalled();
});

it("keeps a sandbox at its repository's count and stops it after the review's turn", async () => {
  mocks.get.mockResolvedValue(vercel(4));
  const review = session("http", "turn_review");
  const opened = await openReviewSandbox(review.ctx, REPO);
  expect(mocks.reviewProfile).toHaveBeenCalledWith(REPO);
  expect(opened).toEqual({ sandbox: review.handles[0], profile: PROFILE });
  expect(review.handles[0].stop).not.toHaveBeenCalled();

  const end = session("http", "turn_review");
  await stopSandbox(end.ctx, "turn_review");
  expect(end.handles[0].stop).toHaveBeenCalledOnce();
});

it("resizes a sandbox at another count: update, stop, then open again", async () => {
  const calls: string[] = [];
  const update = vi.fn(async () => {
    calls.push("update");
  });
  mocks.get.mockResolvedValue(vercel(8, update));
  const { ctx, handles } = session("http", "turn_resize", calls);
  const { sandbox } = await openReviewSandbox(ctx, REPO);
  expect(update).toHaveBeenCalledWith({ resources: { vcpus: 4 } });
  expect(calls).toEqual(["open", "open", "update", "stop 1", "open"]);
  expect(sandbox).toBe(handles[1]);
});

it("keeps the open sandbox when the settings cannot be read", async () => {
  mocks.reviewProfile.mockRejectedValue(new Error("neon"));
  mocks.get.mockResolvedValue(vercel(8));
  const { ctx, handles } = session("http", "turn_outage");
  const opened = await openReviewSandbox(ctx, REPO);
  expect(opened).toEqual({ sandbox: handles[0], profile: null });
  expect(handles[0].stop).not.toHaveBeenCalled();
});
