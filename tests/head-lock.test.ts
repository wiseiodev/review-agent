import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import channel, { freshTurns } from "../agent/channels/github";
import { cliReviews, repoSettings, routeRules } from "../agent/lib/db/schema";
import { OPEN_REVIEW_ACTION, reviewCount } from "../agent/lib/settings";
import { GITHUB_CONTEXT_END } from "../agent/lib/target";

// PRs 7 and 8 have the same head commit. Each test sends both PRs'
// deliveries through the channel's route, with the real locks and check writes.
// Only the database's answers and GitHub's are stand-ins.
const head = "a".repeat(40);
const base = "b".repeat(40);
const cli = "c597de6c-949b-4367-841a-e98db01fcfef";

const getDb = vi.hoisted(() => vi.fn());
const runningHead = vi.hoisted(() => vi.fn());
const findings = vi.hoisted(() => ({ 7: 0, 8: 0 }) as Record<number, number>);

vi.mock("../agent/lib/db/client", () => ({ getDb }));
vi.mock("@vercel/connect", async (original) => ({
  ...(await original<typeof import("@vercel/connect")>()),
  getToken: async () => "token",
}));
vi.mock("@vercel/connect/eve", () => ({
  connectGitHubCredentials: () => ({ webhookVerifier: async () => true }),
}));
vi.mock("../agent/lib/settings", async (original) => {
  const settings = await original<typeof import("../agent/lib/settings")>();
  return {
    ...settings,
    gateFor: async () => ({ ...settings.DEFAULT_GATE, prReviewLimit: 1 }),
    readGate: async () => settings.DEFAULT_GATE,
    headReviewed: async () => false,
    reviewCount: vi.fn(async () => 0),
  };
});
vi.mock("../agent/lib/cli-reviews", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-reviews")>()),
  linkCliReviews: async () => ({
    headSha: "a".repeat(40),
    treeSha: "d".repeat(40),
    baseSha: "b".repeat(40),
  }),
}));
vi.mock("../agent/lib/db/reviews", async (original) => {
  const { inOrder, concludeInOrder } =
    await original<typeof import("../agent/lib/db/reviews")>();
  return {
    inOrder,
    concludeInOrder,
    reviewRunning: async () => false,
    requestedHeads: async () => [],
    reviewedHeads: async (_repo: string, pr: number) => [
      { findings: findings[pr] },
    ],
    latestReviewsOf: async () => [],
    runningHead,
    recordRequest: async () => {},
  };
});

type Run = { id: number; status: string; external_id?: string };

let settings: Record<string, unknown>;
let runs: Run[];
let sends: number[];
// What each connection did, in order: a lock that it took, or a table it read.
let steps: string[];
// The connection that holds each lock.
let holders: Map<string, { connection: number; ended: Promise<void> }>;
let refused: string | null;
let onHeadLock: () => void;
// The first read of the head's runs returns after the other delivery read them
// too, or waits for a lock. So without a shared lock, both reads come before
// each write.
let arrivals: number;
let bothArrived: { promise: Promise<void>; resolve: () => void };
const arrive = () => {
  if (++arrivals === 2) bothArrived.resolve();
};

const configuration = () => ({
  gptRoute: settings.gptRoute,
  profile: Object.fromEntries(
    Object.entries(settings).filter(([key]) => key !== "gptRoute"),
  ),
  rules: [],
});

function database() {
  let connections = 0;
  const connect = (connection: number, ended: Promise<void>) => {
    // As in Postgres, a failed statement ends the transaction until a rollback
    // to a savepoint, which also undoes a later `set local`.
    let failed = false;
    let limit = "";
    const db = {
      execute: async (query: SQL) => {
        const { sql: text, params } = new PgDialect().sqlToQuery(query);
        if (params.length === 0) {
          limit = `, after ${text}`;
          return;
        }
        const [key, target] = params.map(String);
        if (key === refused) {
          failed = true;
          throw new Error("canceling statement");
        }
        const lock = `${key} ${target}`;
        for (
          let held = holders.get(lock);
          held && held.connection !== connection;
          held = holders.get(lock)
        ) {
          arrive();
          await held.ended;
        }
        holders.set(lock, { connection, ended });
        steps.push(`${connection}: ${lock}${limit}`);
        if (key.endsWith(":head")) onHeadLock();
      },
      // A nested transaction is a savepoint on the same connection.
      transaction: async (run: (tx: unknown) => unknown) => {
        const before = limit;
        try {
          const result = await run(db);
          if (failed) throw new Error("current transaction is aborted");
          return result;
        } catch (error) {
          failed = false;
          limit = before;
          throw error;
        }
      },
      select: () => ({
        from: (table: unknown) => {
          const rows =
            table === repoSettings
              ? [settings]
              : table === routeRules
                ? []
                : table === cliReviews
                  ? stored
                  : null;
          if (!rows) throw new Error("The test has no rows of this table.");
          if (table === repoSettings) steps.push(`${connection}: settings`);
          return {
            where: () =>
              Object.assign(Promise.resolve(rows), {
                orderBy: async () => rows,
              }),
          };
        },
      }),
    };
    return db;
  };
  return {
    ...connect(0, Promise.resolve()),
    transaction: async (run: (tx: unknown) => unknown) => {
      const connection = ++connections;
      const { promise, resolve } = Promise.withResolvers<void>();
      try {
        return await run(connect(connection, promise));
      } finally {
        for (const [lock, held] of holders) {
          if (held.connection === connection) holders.delete(lock);
        }
        resolve();
      }
    },
  };
}
let stored: unknown[];

beforeEach(() => {
  settings = { gptRoute: "terra", testCommand: null };
  stored = [
    {
      id: cli,
      actor: "writer",
      mode: "committed",
      status: "completed",
      result: { score: 5, findings: [] },
      configuration: configuration(),
      generatedFiles: [],
      baseGeneratedFiles: null,
    },
  ];
  runs = [];
  sends = [];
  steps = [];
  holders = new Map();
  refused = null;
  onHeadLock = () => {};
  arrivals = 0;
  bothArrived = Promise.withResolvers<void>();
  findings[7] = 0;
  findings[8] = 0;
  vi.mocked(reviewCount).mockResolvedValue(0);
  runningHead.mockResolvedValue(null);
  getDb.mockReturnValue(database());
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    if (path.includes("/check-runs")) {
      if (!init?.method) {
        const read = runs.map((run) => ({ ...run }));
        arrive();
        await bothArrived.promise;
        return Response.json({ check_runs: read });
      }
      const body = JSON.parse(String(init.body));
      if (init.method === "PATCH") {
        const run = runs.find((r) => path.endsWith(`/${r.id}`));
        Object.assign(run as Run, body);
        return Response.json(run);
      }
      const run = {
        ...body,
        id: runs.length + 1,
        app: { slug: "review-agent" },
      };
      runs.push(run);
      return Response.json(run);
    }
    if (path.includes("/compare/")) return Response.json({ files: [] });
    return Response.json({
      number: Number(path.split("/").at(-1)),
      title: "A change",
      head: { sha: head, ref: "feature" },
      base: { sha: base, ref: "main" },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const repository = {
  id: 3,
  name: "web",
  full_name: "acme/web",
  owner: { login: "acme" },
};

/** Sends one PR's webhook delivery, and returns the action's answer, if any. */
async function deliver(pr: number, action = "opened") {
  const route = channel.routes[0] as unknown as {
    handler: (request: Request, args: unknown) => Promise<Response>;
  };
  const work: Promise<unknown>[] = [];
  const response = await route.handler(
    new Request("https://agent.test/eve/v1/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": `d${pr}`,
      },
      body: JSON.stringify({
        action,
        repository,
        sender: { login: "robin", type: "User" },
        pull_request: {
          number: pr,
          title: "A change",
          head: { sha: head, ref: "feature" },
          base: { sha: base, ref: "main", repo: repository },
        },
      }),
    }),
    {
      from: () => ({
        compact: async () => ({ deliveryId: "d", sessionId: "s" }),
        send: async () => void sends.push(pr),
      }),
      waitUntil: (promise: Promise<unknown>) => void work.push(promise),
    },
  );
  await Promise.all(work);
  return action === OPEN_REVIEW_ACTION
    ? ((await response.json()) as { review: string }).review
    : null;
}

/** Starts the first delivery, and the second one when the first has its turn. */
async function inTurn(first: number, second: number) {
  const started = deliver(first);
  await vi.waitUntil(() => arrivals > 0);
  await Promise.all([started, deliver(second)]);
}

const kinds = () =>
  runs.map((run) =>
    run.external_id?.startsWith("cli-review:") ? "cli" : run.status,
  );

describe("two PRs with one head commit", () => {
  it("get one check when a clean CLI review covers both", async () => {
    await Promise.all([deliver(7), deliver(8)]);

    expect(kinds()).toEqual(["cli"]);
    expect(sends).toEqual([]);
  });

  // PR 8's last review reported findings, so PR 8 needs its fix review.
  it("share one queued run when one PR queues its review first", async () => {
    findings[8] = 2;

    await inTurn(8, 7);

    expect(kinds()).toEqual(["queued"]);
    expect(sends).toEqual([8, 7]);
  });

  it("leave the queued run as the newest when the CLI review's check posts first", async () => {
    findings[8] = 2;

    await inTurn(7, 8);

    expect(kinds()).toEqual(["cli", "queued"]);
    expect(sends).toEqual([8]);
  });

  // PR 8 has its repository's limit of reviews, so its delivery posts a
  // `Not reviewed` check.
  const limited = async (_repo: string, pr: number) => (pr === 8 ? 1 : 0);

  it("keep the CLI review's check when a Not reviewed delivery waits for it", async () => {
    vi.mocked(reviewCount).mockImplementation(limited);

    await inTurn(7, 8);

    expect(kinds()).toEqual(["cli"]);
    expect(sends).toEqual([]);
  });

  it("start the other PR's review when the Not reviewed check posts first", async () => {
    vi.mocked(reviewCount).mockImplementation(limited);

    await inTurn(8, 7);

    expect(kinds()).toEqual(["completed", "queued"]);
    expect(sends).toEqual([7]);
  });

  it("start one review when the admin requests one for both", async () => {
    const answers = await Promise.all([
      deliver(7, OPEN_REVIEW_ACTION),
      deliver(8, OPEN_REVIEW_ACTION),
    ]);

    expect(answers.sort()).toEqual(["started", "taken"]);
    expect(kinds()).toEqual(["queued"]);
    expect(sends).toHaveLength(1);
  });
});

describe("one delivery", () => {
  beforeEach(() => bothArrived.resolve());

  const send = "acme/web:send 7";
  // Each lock after the first one waits at most 30 seconds.
  const limit = ", after set local lock_timeout = '30s'";
  const onHead = `acme/web:head ${head}${limit}`;
  const onResult = `acme/web 7${limit}`;
  const locks = () => steps.filter((step) => !step.endsWith("settings"));

  it("takes the send lock, the head's lock, and the result lock in that order, on one connection", async () => {
    await deliver(7);
    expect(locks()).toEqual([`1: ${send}`, `1: ${onHead}`]);

    steps = [];
    runs = [];
    vi.mocked(reviewCount).mockResolvedValue(1);
    await deliver(7);
    expect(locks()).toEqual([`2: ${send}`, `2: ${onHead}`, `2: ${onResult}`]);

    steps = [];
    runs = [];
    await deliver(7, OPEN_REVIEW_ACTION);
    expect(locks()).toEqual([`3: ${send}`, `3: ${onHead}`]);
  });

  it("starts the PR review without the head's lock, and its queued run still posts", async () => {
    refused = "acme/web:head";

    await deliver(7);

    expect(kinds()).toEqual(["queued"]);
    expect(sends).toEqual([7]);
  });

  it("posts the Not reviewed check without the head's lock, and still limits its wait for the result lock", async () => {
    refused = "acme/web:head";
    vi.mocked(reviewCount).mockResolvedValue(1);

    await deliver(7);

    expect(runs).toMatchObject([{ conclusion: "neutral" }]);
    expect(sends).toEqual([]);
    expect(locks()).toEqual([`1: ${send}`, `1: ${onResult}`]);
  });

  // That read only chooses the text of the queued run.
  it("reports a sent review as sent when the read of the PR's running review fails", async () => {
    refused = "running";
    runningHead.mockImplementation((_repo, _pr, db) =>
      db.execute(sql`select ${"running"}`),
    );
    const source = { compact: async () => {}, send: async () => "sent" };
    const delivery = {
      auth: null,
      context: [
        `<github_context>\nrepository: acme/web\npull_request_number: 7\nhead_sha: ${head}\n</github_context>`,
        `<github_pull_request>\nbase_sha: ${base}\nhead_sha: ${head}\n</github_pull_request>`,
        GITHUB_CONTEXT_END,
      ],
      state: {
        owner: "acme",
        repo: "web",
        pullRequestNumber: 7,
        issueNumber: null,
        conversationKind: "pull_request",
      },
    };

    await expect(
      freshTurns((() => source) as never)("pull:7" as never).send(
        "Pull request opened: #7 A change",
        delivery as never,
      ),
    ).resolves.toBe("sent");
    expect(kinds()).toEqual(["queued"]);
  });

  it.each([
    ["a profile", { testCommand: "pnpm test" }],
    ["the GPT route", { gptRoute: "sol" }],
  ])(
    "starts the PR review when %s changed while the delivery waited for its locks",
    async (_what, change) => {
      onHeadLock = () => Object.assign(settings, change);

      await deliver(7);

      expect(kinds()).toEqual(["queued"]);
      expect(sends).toEqual([7]);
      // The first read is the early exit, before the locks. The second one is
      // on the connection that holds them.
      expect(steps.slice(0, 4)).toEqual([
        "0: settings",
        `1: ${send}`,
        `1: ${onHead}`,
        "1: settings",
      ]);
    },
  );
});
