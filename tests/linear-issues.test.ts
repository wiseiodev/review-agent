import { beforeEach, expect, it, vi } from "vitest";
import hook from "../agent/hooks/review-records";
import { prText } from "../agent/lib/github";
import { linearIssueKeys } from "../agent/lib/linear-issues";
import type { ReviewResult } from "../agent/lib/review";
import { GITHUB_CONTEXT_END } from "../agent/lib/target";
import checkoutPr from "../agent/tools/checkout_pr";
import checkoutSnapshot from "../agent/tools/checkout_snapshot";
import submitReview from "../agent/tools/submit_review";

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
vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  sandboxToken: async () => "token",
  prText: vi.fn(),
}));
vi.mock("../agent/lib/sandbox", () => ({
  openReviewSandbox: async () => ({
    sandbox: {
      setNetworkPolicy: async () => {},
      writeTextFile: async () => {},
      run: async ({ command }: { command: string }) => ({
        exitCode: 0,
        stdout: command.includes("air-snapshot.py") ? "a".repeat(40) : "",
        stderr: "",
      }),
    },
    profile: null,
  }),
}));
vi.mock("../agent/lib/related", () => ({ listChange: async () => null }));
vi.mock("../agent/lib/install", () => ({
  thenInstall: (checkout: unknown) => checkout,
}));
vi.mock("../agent/lib/db/reviews", () => ({
  reviewedHeads: async () => [],
  fixReview: async () => null,
}));
vi.mock("../agent/lib/cli-snapshot", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-snapshot")>()),
  snapshotSchema: { parse: (payload: unknown) => payload },
  notReviewed: () => [],
}));
vi.mock("../agent/lib/cli-reviews", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-reviews")>()),
  cliReview: async () => ({
    actor: "github:5",
    payload: {
      repo: "acme/web",
      branch: "ops-7-retry",
      baseSha: "b".repeat(40),
      treeSha: "c".repeat(40),
      instructions:
        "Linear issue: ENG-9\n\nReview against the Done-when of ENG-10.",
      files: [],
    },
  }),
}));
const routing = vi.hoisted(() => ({ head: "" }));
vi.mock("../agent/lib/route", () => ({
  route: { get: () => ({ turnId: turn, headSha: routing.head }) },
}));

const head = "a".repeat(40);
const newer = "d".repeat(40);
let turns = 0;
let turn = "";
beforeEach(() => {
  turn = `turn-${++turns}`;
  routing.head = head;
  vi.mocked(prText).mockReset().mockResolvedValue({
    title: "fix(gateway): tag calls",
    branch: "eng-2604-gateway-tags",
    body: "Follows ENG-1.",
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
});

const context = (auth: unknown, headSha = head) =>
  ({
    session: { id: "session", turn: { id: turn }, auth: { current: auth } },
    messages: [
      `<github_context>\nrepository: acme/web\npull_request_number: 7\nhead_sha: ${headSha}\n</github_context>`,
      `<github_pull_request>\nbase_sha: ${"b".repeat(40)}\nhead_sha: ${headSha}\n</github_pull_request>`,
      GITHUB_CONTEXT_END,
    ].map((content) => ({ role: "user", content })),
  }) as never;
const github = { attributes: { repository: "acme/web" } };
const cli = {
  authenticator: "air-cli",
  principalId: "github:5",
  attributes: { cliReviewId: "review-1" },
};
const checkout = (headSha = head) => {
  routing.head = headSha;
  return checkoutPr.execute({}, context(github, headSha));
};
const submit = (
  auth: unknown = github,
  unavailable: ReviewResult["unavailableContext"] = [],
) =>
  Promise.resolve(
    submitReview.execute(
      {
        headSha: routing.head,
        score: 5,
        scoreReasons: [],
        findings: [],
        repairChecks: [],
        workflowCheck: "Followed the change.",
        commands: [],
        doneWhen: [],
        overview: {
          purpose: "Tags calls.",
          changes: [{ behavior: "Tags.", verified: "Read a.ts." }],
        },
        summary: "Checked.",
        checksNotRun: [],
        unavailableContext: unavailable,
      },
      context(auth, routing.head),
    ),
  );
const call = (name: string) =>
  hook.events?.["call.requested"]?.(
    {
      data: { capability: { kind: "tool", name } },
      scope: { turnId: turn },
    } as never,
    {} as never,
  );

it("takes keys from the title, the branch, and lines that start with a Linear word", () => {
  expect(
    linearIssueKeys(
      ["feat: eval (WEB-98)", "codex/eng-2604-gateway-tags"],
      [
        "Closes ENG-2479, OPS-3",
        "part of https://linear.app/acme/issue/ENG-5/slug",
        "Related work: ENG-6",
        "This follows ENG-7 and closes ENG-8.",
        "Relates to ENG-9",
        "  Updates ENG-10",
        "Linear issue ENG-11",
        "Linear issue: ENG-12",
      ].join("\r\n"),
    ),
  ).toEqual([
    "WEB-98",
    "ENG-2604",
    "ENG-2479",
    "OPS-3",
    "ENG-5",
    "ENG-9",
    "ENG-10",
    "ENG-11",
    "ENG-12",
  ]);
  expect(linearIssueKeys(["fix: typo", "main"], "Refactor ENG-1.")).toEqual([]);
});

it("gives null without a Linear connector, so no review must read an issue", () => {
  expect(linearIssueKeys(["ENG-1"], "Closes ENG-2", null)).toBeNull();
});

it("refuses one submission of a turn that did not try to read its issue", async () => {
  await expect(checkout()).resolves.toMatchObject({
    linearIssues: ["ENG-2604"],
  });
  // A search for the tools is not a try.
  await call("eve__search");
  await expect(submit()).rejects.toThrow(
    /ENG-2604.*issue and its comments.*Done-when.*submit again/s,
  );
  expect(vi.mocked(console.info).mock.calls).toEqual([
    [
      JSON.stringify({
        event: "review.issue_unread",
        sessionId: "session",
        turnId: turn,
        keys: 1,
      }),
    ],
  ]);
  await expect(submit()).resolves.toBeDefined();
});

// Eve names the connection alone when it cannot list the connection's tools.
it.each(["linear__get_issue", "linear"])(
  "accepts a turn that requested a Linear call, also one that fails: %s",
  async (name) => {
    await checkout();
    await call(name);
    const failed = { source: "linear" as const, reason: "The read failed." };
    await expect(submit(github, [failed])).resolves.toMatchObject({
      result: { unavailableContext: [failed] },
    });
  },
);

it("keeps the rule when a push joins the turn with a new head", async () => {
  // The first head names no issue, so only the joined head's key can refuse.
  vi.mocked(prText).mockResolvedValueOnce({
    title: "fix: typo",
    branch: "typo",
    body: "",
  });
  await checkout();
  await checkout(newer);
  await expect(submit()).rejects.toThrow("ENG-2604");
  // The turn was already refused once.
  await checkout(head);
  await expect(submit()).resolves.toBeDefined();

  turn = "turn-read-before-push";
  await checkout();
  await call("linear__list_comments");
  await checkout(newer);
  await expect(submit()).resolves.toBeDefined();

  // A failed read of the new head keeps the keys.
  turn = "turn-unread-push";
  await checkout();
  vi.mocked(prText).mockResolvedValue(null);
  await checkout(newer);
  await expect(submit()).rejects.toThrow("ENG-2604");
});

it("reads the body line `Linear issue`, one of Linear's closing words", async () => {
  vi.mocked(prText).mockResolvedValue({
    title: "fix: typo",
    branch: "typo",
    body: "Linear issue: OPS-276",
  });
  await expect(checkout()).resolves.toMatchObject({
    linearIssues: ["OPS-276"],
  });
  await expect(submit()).rejects.toThrow("OPS-276");
});

it("never refuses a change that names no key, or an API turn", async () => {
  vi.mocked(prText).mockResolvedValue({
    title: "fix: typo",
    branch: "typo",
    body: "",
  });
  await expect(checkout()).resolves.toMatchObject({ linearIssues: [] });
  await expect(submit()).resolves.toBeDefined();

  turn = "turn-api";
  vi.mocked(prText).mockClear();
  await expect(
    checkoutPr.execute({}, {
      session: { id: "session", turn: { id: turn }, auth: { current: null } },
      messages: [
        {
          role: "user",
          content: `Review pull request #7. Closes ENG-1\nRepository: acme/web\nBase SHA: ${"b".repeat(40)}\nHead SHA: ${head}`,
        },
      ],
    } as never),
  ).resolves.toMatchObject({ linearIssues: [] });
  expect(prText).not.toHaveBeenCalled();
  await expect(submit(null)).resolves.toBeDefined();
});

it("holds a CLI turn to the keys of its branch and instructions", async () => {
  await expect(
    checkoutSnapshot.execute({}, context(cli)),
  ).resolves.toMatchObject({ linearIssues: ["OPS-7", "ENG-9", "ENG-10"] });
  await expect(submit(cli)).rejects.toThrow("OPS-7, ENG-9, ENG-10");
  await expect(submit(cli)).resolves.toBeDefined();
});
