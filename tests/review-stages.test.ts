import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import hook from "../agent/hooks/review-records";
import {
  checkReports,
  concludeInOrder,
  finishReview,
  inOrder,
  pendingRequests,
  setConclusion,
  settleRequests,
  sinceLastReview,
  underPrLock,
} from "../agent/lib/db/reviews";
import { queueCheck, waiting } from "../agent/lib/publish";
import { route } from "../agent/lib/route";

vi.mock("@vercel/connect", async (original) => ({
  ...(await original<typeof import("@vercel/connect")>()),
  getToken: async () => "token",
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

vi.mock("eve/hooks", () => ({ defineHook: (hook: unknown) => hook }));
// The tests give the settled call itself as the session's view.
vi.mock("eve/events", () => ({ call: (view: unknown) => view }));
vi.mock("eve/tools", () => ({
  toolResultFrom: (
    settled: { name: string; output: unknown },
    tool: { name: string },
  ) => (settled.name === tool.name ? { output: settled.output } : undefined),
}));
vi.mock("../agent/tools/checkout_pr", () => ({
  default: { name: "checkout_pr" },
}));
vi.mock("../agent/tools/start_checks", () => ({
  default: { name: "start_checks" },
}));
vi.mock("../agent/tools/submit_review", () => ({
  default: { name: "submit_review" },
}));

vi.mock("../agent/lib/route", () => {
  let value: unknown = null;
  return {
    route: {
      get: () => value,
      update: (fn: (v: unknown) => unknown) => {
        value = fn(value);
      },
    },
  };
});
vi.mock("../agent/lib/refusal", () => ({ turnRefusal: () => null }));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  turnReviews: async () => true,
  findingThreadLimit: async () => 3,
  readGate: async () => null,
}));
vi.mock("../agent/lib/db/reviews", () => ({
  checkReports: vi.fn(async () => []),
  latestReviewsOf: vi.fn(async () => []),
  writeCheck: vi.fn(),
  inOrder: vi.fn(),
  concludeInOrder: vi.fn(
    async (_repo: string, _pr: number, conclude: (db: unknown) => unknown) =>
      conclude({}),
  ),
  underPrLock: vi.fn(
    async (_repo: string, _pr: number, write: (tx: unknown) => unknown) =>
      write({}),
  ),
  startReview: vi.fn(async () => undefined),
  saveResult: vi.fn(async () => undefined),
  finishReview: vi.fn(async () => null),
  findingThreads: vi.fn(async () => []),
  sinceLastReview: vi.fn(async () => null),
  closingChecksOf: vi.fn(async () => null),
  setFindingThreads: vi.fn(async () => undefined),
  fixedThreads: vi.fn(async () => []),
  setConclusion: vi.fn(async () => undefined),
  pendingRequests: vi.fn(async () => []),
  settleRequests: vi.fn(async () => undefined),
}));

const repo = "acme/shop";
const pr = 7;
const head = "a".repeat(40);
const newer = "b".repeat(40);
const turnId = "turn-1";

interface Run {
  id: number;
  head: string;
  status: string;
  startedAt?: string;
  externalId?: string;
  conclusion?: string;
  titles: string[];
  summaries: string[];
}

// GitHub's check runs for the test's heads. Each output write adds to the
// run's titles, so a test reads the stages that the run showed, in order.
function github(runs: Run[]) {
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const one = /\/check-runs\/(\d+)$/.exec(path);
    if (!init?.method) {
      if (one) return Response.json(runs.find((r) => r.id === Number(one[1])));
      const forHead = /\/commits\/([0-9a-f]+)\/check-runs/.exec(path)?.[1];
      if (forHead) {
        return Response.json({
          check_runs: runs
            .filter((r) => r.head === forHead)
            .map((r) => ({
              id: r.id,
              status: r.status,
              conclusion: r.conclusion ?? null,
              started_at: r.startedAt ?? null,
              external_id: r.externalId ?? "",
              app: { slug: "review-agent" },
              output: { title: r.titles.at(-1) ?? null },
            })),
        });
      }
      return Response.json([]);
    }
    const body = JSON.parse(String(init.body)) as {
      status?: string;
      conclusion?: string;
      head_sha?: string;
      output?: { title: string; summary: string };
    };
    if (path.endsWith("/check-runs") && init.method === "POST") {
      const posted: Run = {
        id: 100 + runs.length,
        head: body.head_sha ?? "",
        status: body.status ?? "queued",
        conclusion: body.conclusion,
        titles: body.output ? [body.output.title] : [],
        summaries: body.output ? [body.output.summary] : [],
      };
      runs.push(posted);
      return Response.json({ id: posted.id });
    }
    const run = one && runs.find((r) => r.id === Number(one[1]));
    if (run) {
      run.status = body.status ?? run.status;
      run.conclusion = body.conclusion ?? run.conclusion;
      if (body.output) {
        run.titles.push(body.output.title);
        run.summaries.push(body.output.summary);
      }
    }
    return Response.json({ id: 1 });
  });
}

const queued = (id: number, sha = head): Run => ({
  id,
  head: sha,
  status: "queued",
  titles: ["Queued: waiting for the reviewer to start"],
  summaries: ["The reviewer accepted a review of this head."],
});

const ctx = (token = `github:repo:1:pull:${pr}`) =>
  ({
    session: { id: "session-1", turn: { id: turnId }, auth: {} },
    channel: { kind: "channel:github", continuationToken: token },
  }) as never;

// The hook's handlers, called as Eve calls them.
const events = hook.events as unknown as Record<
  string,
  (event: unknown, ctx: never) => unknown
>;
const TURN_START = "2026-11-08T00:00:00.000Z";
let now = TURN_START;
const fire = async (type: string, data: unknown, context = ctx()) => {
  if (!events[type]) throw new Error(`The hook has no handler for ${type}.`);
  return events[type](
    { type, data, scope: { turnId } },
    Object.assign(context, { now: new Date(now) }),
  );
};

const call = (
  name: string,
  input: Record<string, unknown> = {},
  context = ctx(),
) =>
  fire(
    "call.requested",
    { callId: "c", capability: { kind: "tool", name }, input },
    context,
  );

const settle = (name: string, output: unknown, context = ctx()) =>
  fire(
    "call.settled",
    { callId: "c", outcome: "completed" },
    Object.assign(context, { view: { name, output } }),
  );

const routed = (headSha: string, repository = repo) =>
  route.update(
    () =>
      ({
        turnId,
        repository,
        headSha,
      }) as never,
  );

const checkedOut = (headSha: string, repository = repo) =>
  settle("checkout_pr", {
    repository,
    pullRequest: pr,
    baseSha: "c".repeat(40),
    headSha,
    headCommittedAt: "2026-11-08T00:00:00Z",
    conflicts: [],
  });

const checksStarted = () => settle("start_checks", { started: true });

const submitted = (headSha: string) =>
  settle("submit_review", {
    result: {
      headSha,
      score: 5,
      scoreReasons: [],
      findings: [],
      commands: [],
      doneWhen: [],
      overview: { purpose: "Purpose.", changes: [] },
      summary: "No defect.",
      checksNotRun: [],
      unavailableContext: [],
      fixedFindings: [],
    },
    report: "Report.",
  });

beforeEach(async () => {
  now = TURN_START;
  vi.mocked(underPrLock).mockClear();
  vi.mocked(finishReview).mockClear();
  routed(head);
  await fire("turn.started", { turnId });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the stages of a review's check", () => {
  // WEB-42's Done-when: one run goes through each stage, without percentages.
  it("moves one run through preparing, reviewing, verifying, publishing, and completed", async () => {
    const runs = [queued(9)];
    github(runs);

    await call("checkout_pr");
    expect(runs[0]).toMatchObject({ status: "queued" });

    await checkedOut(head);
    expect(runs[0]).toMatchObject({ status: "in_progress" });

    await call("bash", { command: "git diff --stat" });
    expect(runs[0]?.titles.at(-1)).toBe("Reviewing");

    await checksStarted();
    await checksStarted();
    await submitted(head);
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "completed",
      conclusion: "neutral",
    });
    expect(runs[0]?.titles.slice(1, 5)).toEqual([
      "Preparing",
      "Reviewing",
      "Verifying",
      "Publishing",
    ]);
    // The completed output follows Publishing, and no stage counts progress.
    expect(runs[0]?.titles).toHaveLength(6);
    expect(
      [...(runs[0]?.titles ?? []), ...(runs[0]?.summaries ?? [])].join(" "),
    ).not.toMatch(/\d\s*%/);
  });

  // The section and the failing checks come from the records, and the
  // PR review posts without them when the records cannot be read.
  it.each([false, true])(
    "posts the PR review, also when the records cannot be read: %s",
    async (unread) => {
      const runs = [queued(9)];
      github(runs);
      const stub = fetch;
      const posted: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.endsWith(`/pulls/${pr}/reviews`)) {
          posted.push(JSON.parse(String(init?.body)).body);
        }
        return stub(url, init);
      });
      vi.mocked(sinceLastReview).mockImplementationOnce(async () => {
        if (unread) throw new Error("neon");
        return {
          head: newer,
          fixed: [],
          repeated: [],
          fresh: [{ refs: [2], location: "src/a.ts:1" }],
          unreported: [],
        };
      });
      await checkedOut(head);

      await submitted(head);

      expect(posted).toHaveLength(1);
      expect(posted[0]).toContain("Merge confidence: 5/5");
      expect(posted[0]?.includes("## Since the last review")).toBe(!unread);
    },
  );

  it.each([
    "pnpm install --frozen-lockfile",
    "cat > /tmp/run.sh <<'EOF'\npnpm install --frozen-lockfile\nEOF",
  ])("never moves the stage for a bash call: %s", async (command) => {
    const runs = [queued(9)];
    github(runs);
    await checkedOut(head);

    await call("bash", { command });

    expect(runs[0]?.titles.at(-1)).toBe("Reviewing");
  });

  // A turn whose start could not stop an earlier VM runs no checkout of Eve,
  // and its checkout_pr can fail for the same reason.
  it("concludes the queued run when the turn checked out nothing", async () => {
    const runs = [queued(9)];
    github(runs);
    vi.mocked(inOrder).mockImplementationOnce(async (_repo, _pr, send) =>
      send({} as never, true),
    );

    await call("checkout_pr");
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "completed",
      conclusion: "neutral",
    });
    expect(runs[0]?.titles.at(-1)).toBe("No review result (completed)");
    expect(runs[0]?.summaries.at(-1)).toContain("without a result");
  });

  it("goes from Reviewing to Publishing when a review runs no checks", async () => {
    const runs = [queued(9)];
    github(runs);
    await checkedOut(head);

    await submitted(head);

    expect(runs[0]?.titles.slice(-2)).toEqual(["Reviewing", "Publishing"]);
  });

  it("keeps Publishing when the checks start after the result", async () => {
    const runs = [queued(9)];
    github(runs);
    await checkedOut(head);
    await submitted(head);

    await checksStarted();

    expect(runs[0]?.titles.at(-1)).toBe("Publishing");
  });

  it("keeps the output of a run that a pause concluded during the review", async () => {
    const runs = [queued(9)];
    github(runs);
    await checkedOut(head);
    Object.assign(runs[0] as Run, {
      status: "completed",
      conclusion: "neutral",
    });
    (runs[0] as Run).titles.push("Not reviewed: paused");

    await checksStarted();
    await submitted(head);

    expect(runs[0]?.titles.at(-1)).toBe("Not reviewed: paused");
  });

  it("holds the PR's lock for each stage write", async () => {
    github([queued(9)]);

    await call("checkout_pr");

    expect(underPrLock).toHaveBeenCalledWith(repo, pr, expect.any(Function));
  });

  it("does not move a newer head's check for an older head's result", async () => {
    const runs = [queued(9), queued(10, newer)];
    github(runs);
    await checkedOut(head);

    routed(newer);
    await call("checkout_pr");
    await checkedOut(newer);
    await submitted(head);

    expect(runs[1]?.titles).toEqual([
      "Queued: waiting for the reviewer to start",
      "Preparing",
      "Reviewing",
    ]);
    expect(runs[0]?.titles.at(-1)).toBe("Superseded");
  });

  it("leaves the queued run of a waiting review when the started head is checked out again", async () => {
    const runs = [queued(9)];
    github(runs);
    await checkedOut(head);
    const waitingRun = queued(11);
    runs.push(waitingRun);

    await call("checkout_pr");

    expect(waitingRun.titles).toHaveLength(1);
  });

  it("shows no stage on a reply in a review thread", async () => {
    const runs = [queued(9)];
    github(runs);

    await call(
      "checkout_pr",
      {},
      ctx(`github:repo:1:pull:${pr}:review-comment:55`),
    );

    expect(runs[0]?.titles).toHaveLength(1);
  });

  it("logs a failed stage write and lets the review continue", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 502 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(call("checkout_pr")).resolves.toBeUndefined();

    expect(warn.mock.calls.flat().join(" ")).toContain(
      "github.check_stage_unwritten",
    );
    warn.mockRestore();
  });
});

describe("the stage times that a review records", () => {
  const minute = (m: number) =>
    new Date(Date.parse(TURN_START) + m * 60_000).toISOString();
  const recorded = () => vi.mocked(finishReview).mock.lastCall?.[5];

  it("records the wait before the turn apart from each running stage", async () => {
    github([{ ...queued(9), startedAt: minute(-2) }]);

    now = minute(1);
    await checkedOut(head);
    now = minute(3);
    await checksStarted();
    now = minute(5);
    await checksStarted();
    now = minute(6);
    await submitted(head);
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(recorded()).toEqual([
      { stage: "queued", at: minute(-2) },
      { stage: "preparing", at: TURN_START },
      { stage: "reviewing", at: minute(1) },
      { stage: "verifying", at: minute(3) },
      { stage: "publishing", at: minute(6) },
    ]);
  });

  it.each([
    [
      "a later request renewed the queued run",
      { startedAt: minute(-1), externalId: "open-review-sent" },
    ],
    ["the queued run started after the turn", { startedAt: minute(1) }],
  ])("leaves queue time unknown when %s", async (_why, fields) => {
    github([{ ...queued(9), ...fields }]);

    now = minute(2);
    await checkedOut(head);
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(recorded()?.map((e) => e.stage)).toEqual(["preparing", "reviewing"]);
  });

  it("records the stages when the check run could not start", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 502 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    now = minute(1);
    await checkedOut(head);
    now = minute(2);
    await checksStarted();
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(recorded()?.map((e) => e.stage)).toEqual([
      "preparing",
      "reviewing",
      "verifying",
    ]);
    warn.mockRestore();
  });

  it("records no stages for a review outside a GitHub PR", async () => {
    github([]);

    await settle(
      "checkout_pr",
      {
        repository: repo,
        pullRequest: pr,
        baseSha: "c".repeat(40),
        headSha: head,
        headCommittedAt: TURN_START,
        conflicts: [],
      },
      {
        session: { id: "session-1", turn: { id: turnId }, auth: {} },
        channel: { kind: "http", continuationToken: "api" },
      } as never,
    );
    await fire("turn.settled", { turnId, outcome: "completed" });

    expect(recorded()).toBeNull();
  });
});

// Each pass or block without a gated conclusion reads its inputs and
// writes under a lock of the PR.
describe("a review that ends without a gated conclusion", () => {
  const sendTx = { lock: "send" };
  const resultTx = { lock: "result" };
  const earlier = (conclusion: string): Run => ({
    ...queued(8),
    status: "completed",
    conclusion,
  });
  // A dismissal or a gate change holds the result lock when the turn ends, so
  // its write comes before the turn has the lock.
  const firstUnderResultLock = (write: () => void) =>
    vi
      .mocked(concludeInOrder)
      .mockImplementationOnce(async (_repo, _pr, conclude) => {
        write();
        return conclude(resultTx as never, true);
      });

  beforeEach(() => {
    vi.mocked(concludeInOrder).mockClear();
    vi.mocked(setConclusion).mockClear();
    // One holder of the send lock at a time.
    let held: Promise<unknown> = Promise.resolve();
    vi.mocked(inOrder).mockImplementation((_repo, _pr, send) => {
      const run = held.then(() => send(sendTx as never, true));
      held = run.catch(() => undefined);
      return run;
    });
  });

  it.each([
    ["passes when a dismissal cleared the earlier block first", "success"],
    ["keeps the earlier block when nobody dismissed it", "failure"],
  ])("%s", async (_case, afterWait) => {
    const expected = afterWait === "failure" ? "failure" : "neutral";
    const finished = { id: "review-1", reviewerModel: "m", costUsd: null };

    // The turn has a check run.
    const runs = [earlier("failure"), queued(9)];
    github(runs);
    routed(head);
    await checkedOut(head);
    vi.mocked(finishReview).mockResolvedValueOnce(finished);
    firstUnderResultLock(() => {
      (runs[0] as Run).conclusion = afterWait;
    });
    await fire("turn.settled", { turnId, outcome: "failed" });
    expect(runs[1]).toMatchObject({
      status: "completed",
      conclusion: expected,
    });
    expect(setConclusion).toHaveBeenCalledWith("review-1", expected, resultTx);

    // The turn ended before checkout_pr, so it holds the send lock first and
    // takes the result lock on the send lock's connection.
    const unchecked = [earlier("failure"), queued(9)];
    github(unchecked);
    await fire("turn.started", { turnId });
    firstUnderResultLock(() => {
      (unchecked[0] as Run).conclusion = afterWait;
    });
    await fire("turn.settled", { turnId, outcome: "failed" });
    expect(unchecked[1]).toMatchObject({
      status: "completed",
      conclusion: expected,
    });
    expect(concludeInOrder).toHaveBeenLastCalledWith(
      repo,
      pr,
      expect.any(Function),
      sendTx,
    );
  });

  it.each(["readable", "unreadable"])(
    "keeps a block that a gate change wrote after the gated write failed and the run list is %s",
    async (list) => {
      const runs = [queued(9)];
      github(runs);
      routed(head);
      await checkedOut(head);
      await submitted(head);
      vi.mocked(finishReview).mockResolvedValueOnce({
        id: "review-1",
        reviewerModel: "m",
        costUsd: null,
      });
      vi.mocked(checkReports).mockRejectedValueOnce(new Error("offline"));
      const checks = globalThis.fetch;
      firstUnderResultLock(() => {
        Object.assign(runs[0] as Run, {
          status: "completed",
          conclusion: "failure",
        });
        if (list === "readable") return;
        vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
          url.includes("/commits/")
            ? new Response("down", { status: 500 })
            : checks(url, init),
        );
      });

      await fire("turn.settled", { turnId, outcome: "completed" });

      expect(runs[0]).toMatchObject({ conclusion: "failure" });
      // The record keeps the block too, because the write that failed may not
      // have saved it.
      expect(setConclusion).toHaveBeenCalledWith(
        "review-1",
        "failure",
        resultTx,
      );
    },
  );

  it("leaves a delivery's queued run as the newest when the review ends before checkout", async () => {
    const runs: Run[] = [];
    github(runs);
    const checks = globalThis.fetch;
    // The delivery arrives right after the pass read the head's runs. Without
    // the send lock, it posts its run before the pass writes.
    let delivery: Promise<unknown> | undefined;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const response = await checks(url, init);
      if (!init?.method && !delivery) {
        delivery = inOrder(repo, pr, () =>
          queueCheck(repo, head, waiting(null)),
        );
        await Promise.race([delivery, new Promise((r) => setTimeout(r, 5))]);
      }
      return response;
    });
    routed(head);

    await fire("turn.settled", { turnId, outcome: "failed" });
    await delivery;

    expect(runs.map((r) => r.status)).toEqual(["completed", "queued"]);
  });

  it("still passes the head when the database cannot give the send lock", async () => {
    const runs = [queued(9)];
    github(runs);
    vi.mocked(inOrder).mockImplementationOnce(async (_repo, _pr, send) =>
      send({} as never, false),
    );

    await fire("turn.settled", { turnId, outcome: "failed" });

    expect(runs[0]).toMatchObject({
      status: "completed",
      conclusion: "neutral",
    });
  });
});

// A queued review of a push does not run when a newer push waits for
// its own review.
describe("a review that a newer push supersedes", () => {
  const cancel = vi.fn();
  const context = () =>
    ({
      session: { id: "session-1", turn: { id: turnId }, auth: {} },
      channel: {
        kind: "channel:github",
        continuationToken: `github:repo:1:pull:${pr}`,
      },
      cancel,
    }) as never;
  const pushed = (push = true) =>
    route.update(
      () => ({ turnId, repository: repo, headSha: head, push }) as never,
    );
  // The channel's record of each sent review request (recordRequest).
  let requests: Request[] = [];
  interface Request {
    pr: number;
    headSha: string;
    push: boolean;
    sentAt: Date;
    started?: boolean;
  }
  // Each request is sent after the one built before it.
  let sends = 0;
  const request = (headSha: string, more: Partial<Request> = {}) => ({
    pr,
    headSha,
    push: true,
    sentAt: new Date(Date.UTC(2026, 11, 3, 12, 0, sends++)),
    ...more,
  });
  // The requests that no turn took, as pr:head:kind.
  const pendingKeys = () =>
    requests
      .filter((r) => !r.started)
      .map((r) => `${r.pr}:${r.headSha[0]}:${r.push ? "push" : "other"}`);
  // Other open PRs whose head is the older commit.
  let sharingPulls: unknown[] = [];
  // The check runs of both heads, and the PR whose head is the newer push, or
  // a failed read of the PR. Each check write records whether it held the
  // PR's send lock.
  const writes: { path: string; locked: boolean }[] = [];
  let locked = false;
  function prOn(runs: Run[], prHead: string | null = newer) {
    github(runs);
    const checks = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url.endsWith(`/commits/${head}/pulls`)) {
        return Response.json(sharingPulls);
      }
      if (url.endsWith(`/pulls/${pr}`)) {
        return prHead
          ? Response.json({ head: { sha: prHead } })
          : new Response("unavailable", { status: 502 });
      }
      if (init?.method) writes.push({ path: url, locked });
      return checks(url, init);
    });
  }
  // One model call, up to the event before its request.
  const step = async () => {
    const runId = "run-1";
    await fire("model.requested", { runId, owner: { turnId } }, context());
    if (cancel.mock.calls.length === 0)
      await fire(
        "model.started",
        { runId, modelId: "m", attempt: 0 },
        context(),
      );
  };
  const waitingNewer = () => ({ ...queued(10, newer), startedAt: now });

  beforeEach(() => {
    cancel.mockClear();
    writes.length = 0;
    now = new Date().toISOString();
    requests = [request(head), request(newer)];
    sharingPulls = [];
    vi.mocked(inOrder).mockImplementation(async (_repo, _pr, send) => {
      locked = true;
      try {
        return await send({} as never, true);
      } finally {
        locked = false;
      }
    });
    vi.mocked(pendingRequests).mockImplementation(
      async (_db, _repo, ofPr, ofHead) =>
        requests.filter(
          (r) => !r.started && (r.pr === ofPr || r.headSha === ofHead),
        ),
    );
    vi.mocked(settleRequests).mockImplementation(async (_db, taken) => {
      for (const r of requests) {
        if (
          r.pr === taken.pr &&
          r.headSha === taken.headSha &&
          r.push === taken.push
        ) {
          r.started = true;
        }
      }
    });
  });

  it("cancels before its first model call and passes its head as not reviewed", async () => {
    const runs = [queued(9), waitingNewer()];
    prOn(runs);
    pushed();

    await step();
    expect(cancel).toHaveBeenCalledOnce();
    expect(inOrder).toHaveBeenCalledWith(repo, pr, expect.any(Function));
    await fire("turn.settled", { turnId, outcome: "cancelled" }, context());

    expect(runs[0]).toMatchObject({
      status: "completed",
      conclusion: "neutral",
    });
    expect(runs[0]?.titles).toEqual([
      "Queued: waiting for the reviewer to start",
      "Not reviewed: superseded",
    ]);
    expect(runs[0]?.summaries.at(-1)).toContain("never blocks the merge");
    // The check passed under the send lock, and the end of the turn wrote
    // nothing more.
    expect(writes).toEqual([
      { path: expect.stringContaining("/check-runs/9"), locked: true },
    ]);
    // The newer head keeps its queued run and its request for its own review,
    // and the skipped push settled its own request.
    expect(runs[1]).toMatchObject({ status: "queued" });
    expect(pendingKeys()).toEqual(["7:b:push"]);
    // No checkout ran, so the turn has no review that the PR limit counts.
    expect(runs).toHaveLength(2);
  });

  // F2 on PR #82: the channel admitted both pushes, and a comment's review that
  // ended since then raised the PR's count to its limit. The skip counts no
  // reviews, and the request of the newer push still waits.
  it("cancels when the PR reached its limit after the newer push was sent", async () => {
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // F3 on PR #82: the newer commit has the check of an earlier skip, and the
  // PR's new push to it is sent and waits.
  it("cancels when the newer commit has an earlier not-reviewed check", async () => {
    prOn([
      queued(9),
      {
        ...queued(10, newer),
        status: "completed",
        conclusion: "neutral",
        titles: ["Not reviewed: superseded"],
      },
      { ...queued(11, newer), startedAt: now },
    ]);
    pushed();
    await step();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // F1 on PR #82: a setting or the review limit stopped this PR's newer push,
  // so the channel sent no request for it, and only PR 8 waits on that commit.
  it("runs when only another PR's request waits for the newer commit", async () => {
    requests = [request(head), request(newer, { pr: 8 })];
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // F1 on PR #82: the older commit is also the head of PR 8, whose review
  // waits on the same queued run, or a comment on this PR asked for a review
  // of it. The run stays queued for that review.
  it.each([
    ["another PR", { pr: 8 }, "8:a:push"],
    ["a comment on this PR", { push: false }, "7:a:other"],
  ])(
    "runs and keeps the older run queued when %s waits on it",
    async (_case, other: Partial<Request>, key) => {
      requests.push(request(head, other));
      const runs = [queued(9), waitingNewer()];
      prOn(runs);
      pushed();
      await step();
      expect(cancel).not.toHaveBeenCalled();
      expect(runs[0]).toMatchObject({ status: "queued" });
      expect(writes).toEqual([]);
      // The push settles its own request only.
      expect(pendingKeys()).toEqual(["7:b:push", key]);
    },
  );

  // A later sent push of this PR waits, though the limit stopped the push that
  // moved the PR's head to a third commit.
  it("cancels for this PR's later sent push when a stopped push moved the head", async () => {
    const third = "c".repeat(40);
    const runs = [queued(9), waitingNewer()];
    prOn(runs, third);
    pushed();
    await step();
    expect(cancel).toHaveBeenCalledOnce();
    expect(runs[0]).toMatchObject({ status: "completed" });
  });

  it.each([
    // An old deployment sent the push, or its record failed.
    ["this push has no request", () => [request(newer)]],
    // The PR's request for the newer head came before this push's.
    ["the newer request came first", () => [request(newer), request(head)]],
  ])("runs when %s", async (_case, rows) => {
    requests = rows();
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // A request that no turn took, such as after a failed settle, names a head
  // whose review already ended.
  it("runs when the newer head's review no longer waits", async () => {
    prOn([queued(9), { ...waitingNewer(), status: "completed" }]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
  });

  // Another open PR has the older commit as its head. Its review can wait on
  // the run without a record, or send while this skip decides.
  it("runs when another open PR has the older commit as its head", async () => {
    sharingPulls = [{ number: 8, state: "open", head: { sha: head } }];
    const runs = [queued(9), waitingNewer()];
    prOn(runs);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(runs[0]).toMatchObject({ status: "queued" });
  });

  it("cancels when only a closed PR or this PR has the older commit", async () => {
    sharingPulls = [
      { number: 8, state: "closed", head: { sha: head } },
      { number: pr, state: "open", head: { sha: head } },
    ];
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).toHaveBeenCalledOnce();
  });

  // inOrder runs its callback without the lock when the database cannot give
  // it, and the skip needs the lock.
  it("runs when the PR's send lock was not taken", async () => {
    vi.mocked(inOrder).mockImplementationOnce(async (_repo, _pr, send) =>
      send({} as never, false),
    );
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("runs when the older head's newest run is not queued", async () => {
    prOn([{ ...queued(9), status: "in_progress" }, waitingNewer()]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it.each([
    ["its head is still the PR head", head],
    ["the PR cannot be read", null],
  ])("runs when %s", async (_case, prHead) => {
    prOn([queued(9), waitingNewer()], prHead);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("runs when the requests cannot be read", async () => {
    vi.mocked(pendingRequests).mockRejectedValueOnce(new Error("offline"));
    prOn([queued(9), waitingNewer()]);
    pushed();
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // A comment, the run-checks label, and the admin's request keep their review,
  // and the turn settles the requests of its kind.
  it("runs a review that no push started", async () => {
    requests.push(request(head, { push: false }));
    prOn([queued(9), waitingNewer()]);
    pushed(false);
    await step();
    expect(cancel).not.toHaveBeenCalled();
    expect(pendingKeys()).toEqual(["7:a:push", "7:b:push"]);
  });

  it("never cancels a review after its first model call", async () => {
    requests = [];
    prOn([queued(9)]);
    pushed();
    await step();
    requests = [request(head), request(newer)];
    prOn([queued(9), waitingNewer()]);
    await step();
    expect(cancel).not.toHaveBeenCalled();
  });

  it("never cancels a review that checked out its head", async () => {
    prOn([queued(9), waitingNewer()]);
    pushed();
    await checkedOut(head);
    await step();
    expect(cancel).not.toHaveBeenCalled();
  });
});
