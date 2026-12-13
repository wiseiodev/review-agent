import { ConnectorInstallationRequiredError } from "@vercel/connect";
import type { ChannelFrom, ChannelSource } from "eve/channels";
import type { GitHubChannelState } from "eve/channels/github";
import { SessionNotActiveError } from "eve/sessions";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import channel, {
  dismissal,
  dismissInThread,
  endPullRequestSessions,
  freshTurns,
} from "../agent/channels/github";
import { earlierReviews } from "../agent/instructions/earlier-reviews";
import type { Db } from "../agent/lib/db/client";
import {
  checkReports,
  concludeInOrder,
  dismissFindings,
  earlierFindings,
  inOrder,
  latestReviewsOf,
  recordRequest,
  resultsOfHead,
  reviewedHeads,
  runningHead,
} from "../agent/lib/db/reviews";
import {
  githubCredentials,
  githubGraphql,
  githubRead,
  githubWrite,
  installationToken,
  installedRepo,
  namesAgent,
  prReplies,
  prText,
  repoPermission,
  sandboxToken,
  withGitHubTarget,
} from "../agent/lib/github";
import { concludeFromCli, type prThreads } from "../agent/lib/publish";
import {
  DEFAULT_GATE,
  gateFor,
  headReviewed,
  OPEN_REVIEW_ACTION,
  readGate,
} from "../agent/lib/settings";
import {
  GITHUB_CONTEXT_END,
  pushDelivery,
  reviewTarget,
} from "../agent/lib/target";
import { environment } from "../agent/sandbox";
import { formatGitHubContextBlock } from "../node_modules/eve/dist/src/channels/github/inbound.js";
import { continuationTokenFromState } from "../node_modules/eve/dist/src/channels/github/state.js";
// The context that Eve runs a channel's event handlers in, and its own
// builders of a GitHub delivery's context block and of a conversation's
// address, which its package does not export.
import {
  ContextContainer,
  contextStorage,
} from "../node_modules/eve/dist/src/context/container.js";
import {
  SandboxKey,
  SessionKey,
} from "../node_modules/eve/dist/src/context/keys.js";
import { enterSessionProjectionAt } from "../node_modules/eve/dist/src/harness/session-machine/current.js";

// The context that Eve runs a session's handlers in, before its first event.
function newSession() {
  const eve = new ContextContainer();
  enterSessionProjectionAt(eve, undefined);
  eve.setVirtualContext(SessionKey, {
    sessionId: "s1",
    turn: { id: "t1" },
    auth: { current: null },
  } as never);
  return eve;
}

// Each token names the owner and the repositories that Connect scoped it to,
// and the permissions when the request named any.
const getToken = vi.hoisted(() =>
  vi.fn(
    async (
      _connector: string,
      params: {
        authorizationDetails: {
          org: string;
          repositories?: string[];
          permissions?: string[];
        }[];
      },
    ) => {
      const [{ org, repositories, permissions }] = params.authorizationDetails;
      const token = `token:${org}/${repositories?.join(",") ?? "*"}`;
      return permissions ? `${token}=${permissions.join(",")}` : token;
    },
  ),
);

vi.mock("@vercel/connect", async (original) => ({
  ...(await original<typeof import("@vercel/connect")>()),
  getToken,
}));

vi.mock("@vercel/connect/eve", () => ({
  connectGitHubCredentials: () => ({ webhookVerifier: async () => true }),
}));

// tests/install.test.ts covers the stop of an earlier VM at turn start.
vi.mock("../agent/lib/sandbox", async (original) => ({
  ...(await original<typeof import("../agent/lib/sandbox")>()),
  endEarlierVm: async () => {},
}));

vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  gateFor: vi.fn(async () => ({ skip: null })),
  headReviewed: vi.fn(async () => false),
  readGate: vi.fn(async () => null),
}));

vi.mock("../agent/lib/db/reviews", () => ({
  earlierFindings: vi.fn(async () => []),
  reviewedHeads: vi.fn(async () => [
    { head: "c".repeat(40), at: "t", summary: "No defect." },
  ]),
  inOrder: vi.fn(),
  concludeInOrder: vi.fn(),
  latestReviewsOf: vi.fn(async () => []),
  resultsOfHead: vi.fn(async () => []),
  runningHead: vi.fn(async () => null),
  recordRequest: vi.fn(async () => {}),
  dismissFindings: vi.fn(async () => ["review-1"]),
  checkReports: vi.fn(async () => []),
}));

// The channel asks the publisher whether a clean CLI review concludes a head.
// tests/publish.test.ts covers the publisher's part.
vi.mock("../agent/lib/publish", async (original) => ({
  ...(await original<typeof import("../agent/lib/publish")>()),
  concludeFromCli: vi.fn(async () => null),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("prReplies", () => {
  it("reads every page and keeps the comments by people", async () => {
    const comment = (type: string, login: string) => ({
      user: { type, login },
      created_at: "2026-11-03T21:14:53Z",
      body: `${login} said`,
    });
    const pages = [
      [
        ...Array.from({ length: 99 }, () => comment("Bot", "other-reviewer")),
        comment("User", "a"),
      ],
      [comment("User", "b")],
    ];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return Response.json(pages[urls.length - 1]);
    });

    const replies = await prReplies("acme/review-agent", 6);

    expect(replies.map((r) => r.author)).toEqual(["a", "b"]);
    expect(urls).toEqual([
      "https://api.github.com/repos/acme/review-agent/issues/6/comments?per_page=100&page=1",
      "https://api.github.com/repos/acme/review-agent/issues/6/comments?per_page=100&page=2",
    ]);
  });
});

describe("prText", () => {
  it("reads the title, branch, and whole body that the channel cuts", async () => {
    const long = `${"x".repeat(4_500)}\n## Done when\n- The last item.`;
    const bodies = [long, null];
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return urls.length > 2
        ? new Response("", { status: 502 })
        : Response.json({
            title: "A title",
            head: { ref: "eng-1-fix" },
            body: bodies[urls.length - 1],
          });
    });

    const pull = { title: "A title", branch: "eng-1-fix" };
    expect(await prText("acme/review-agent", 30)).toEqual({
      ...pull,
      body: long,
    });
    expect(await prText("acme/review-agent", 30)).toEqual({
      ...pull,
      body: "",
    });
    expect(await prText("acme/review-agent", 30)).toBeNull();
    expect(urls[0]).toBe(
      "https://api.github.com/repos/acme/review-agent/pulls/30",
    );
  });
});

describe("freshTurns", () => {
  it("drops the PR session's history and sends the turn while it holds the PR's lock", async () => {
    const calls: unknown[][] = [];
    const from = ((address: string) =>
      ({
        compact: async () => {
          calls.push(["compact", address]);
          return { deliveryId: "d", sessionId: "s" };
        },
        send: async (message: string, options: { context?: string[] }) => {
          calls.push(["send", address, message, options.context]);
          return {};
        },
      }) as unknown as ChannelSource<GitHubChannelState>) as ChannelFrom<GitHubChannelState>;
    const state = {
      owner: "acme",
      repo: "review-agent",
      pullRequestNumber: 7,
      issueNumber: null,
    } as GitHubChannelState;
    const lock = async <T>(
      repo: string,
      pr: number,
      send: (db: Db) => Promise<T>,
    ) => {
      calls.push(["lock", repo, pr]);
      const sent = await send({} as Db);
      calls.push(["unlock"]);
      return sent;
    };

    await freshTurns(
      from,
      lock,
    )("repo:1:pull:7").send("Pull request synchronize: #7 x", {
      auth: null,
      context: ["<github_context>"],
      state,
    });

    expect(calls).toEqual([
      ["lock", "acme/review-agent", 7],
      ["compact", "repo:1:pull:7"],
      [
        "send",
        "repo:1:pull:7",
        "Pull request synchronize: #7 x",
        ["<github_context>"],
      ],
      ["unlock"],
    ]);
  });
});

// Only a push's review can be superseded by a newer push.
describe("pushDelivery", () => {
  const head = "a".repeat(40);
  // A delivery as Eve sends it: its context block, the PR block, the
  // channel's end marker, and then the event line or the comment.
  const delivery = (line: string, comment = false) =>
    [
      formatGitHubContextBlock({
        botName: "review-agent",
        deliveryId: "d",
        headSha: head,
        pullRequestNumber: 7,
        repository: {
          fullName: "acme/review-agent",
          id: 1,
          name: "review-agent",
          owner: "acme",
          private: true,
        },
        sender: {
          login: "dev",
          type: "User",
          id: 2,
          htmlUrl: undefined,
          url: undefined,
        },
        ...(comment
          ? { commentUrl: "https://github.com/c", isMentioned: true }
          : {}),
      }),
      `<github_pull_request>\nbase_sha: ${"b".repeat(40)}\nhead_sha: ${head}\n</github_pull_request>`,
      GITHUB_CONTEXT_END,
      line,
    ].map((content) => ({ role: "user" as const, content }));

  it("reads a push", () => {
    expect(pushDelivery(delivery("Pull request synchronize: #7 Fix"))).toBe(
      true,
    );
    // Folded deliveries: the newest one decides.
    expect(
      pushDelivery([
        ...delivery("Pull request labeled: #7 Fix"),
        ...delivery("Pull request synchronize: #7 Fix"),
      ]),
    ).toBe(true);
  });

  it("is not a push for a comment, a label, the admin's request, or an opened PR", () => {
    for (const messages of [
      delivery("Pull request synchronize: #7 Fix", true),
      delivery("Pull request labeled: #7 Fix"),
      delivery(`Pull request ${OPEN_REVIEW_ACTION}: #7 Fix`),
      delivery("Pull request opened: #7 Fix"),
      [
        ...delivery("Pull request synchronize: #7 Fix"),
        ...delivery("Please review", true),
      ],
    ]) {
      expect(pushDelivery(messages)).toBe(false);
    }
  });
});

describe("queued checks", () => {
  const head = "a".repeat(40);
  // A PR delivery's context, as Eve builds it (tests/route.test.ts),
  // and the channel's end marker.
  const context = [
    [
      "<github_context>",
      "repository: acme/review-agent",
      "pull_request_number: 7",
      `head_sha: ${head}`,
      "</github_context>",
    ].join("\n"),
    [
      "<github_pull_request>",
      `base_sha: ${"b".repeat(40)}`,
      `head_sha: ${head}`,
      "</github_pull_request>",
    ].join("\n"),
    GITHUB_CONTEXT_END,
  ];
  const state = (conversationKind: string) =>
    ({
      owner: "acme",
      repo: "review-agent",
      pullRequestNumber: 7,
      issueNumber: null,
      conversationKind,
    }) as GitHubChannelState;
  const options = (kind = "pull_request", blocks = context) => ({
    auth: null,
    context: blocks,
    state: state(kind),
  });
  // The lock's transaction.
  const tx = {
    transaction: (run: (savepoint: unknown) => unknown) => run(tx),
  } as unknown as Db;
  // One send at a time, as the PR's advisory lock gives.
  function serialLock() {
    let held = Promise.resolve();
    return async <T>(
      _repo: string,
      _pr: number,
      send: (db: Db) => Promise<T>,
    ) => {
      const earlier = held;
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      await earlier;
      try {
        return await send(tx);
      } finally {
        release();
      }
    };
  }

  // Records each GitHub call, each compaction, and each send in order. The head
  // has no check run yet, and each write returns run 41.
  function github({
    compact = async () => ({ deliveryId: "d", sessionId: "s" }),
    send = async () => ({}),
  }: {
    compact?: () => Promise<unknown>;
    send?: () => Promise<unknown>;
  } = {}) {
    const calls: string[] = [];
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push(
        `${init?.method ?? "GET"} ${url.replace("https://api.github.com", "")}`,
      );
      if (!init?.method) return Response.json({ check_runs: [] });
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ id: 41 });
    });
    const from = (() =>
      ({
        compact: async () => {
          calls.push("compact");
          return compact();
        },
        send: async () => {
          calls.push("send");
          return send();
        },
      }) as unknown as ChannelSource<GitHubChannelState>) as ChannelFrom<GitHubChannelState>;
    return {
      calls,
      bodies,
      deliveries: freshTurns(from, serialLock())("repo:1:pull:7"),
    };
  }

  it("posts a queued check with its waiting reason before it sends the review", async () => {
    vi.mocked(runningHead).mockResolvedValueOnce("c".repeat(40));
    const { calls, bodies, deliveries } = github();

    await deliveries.send("Pull request synchronize: #7 x", options());

    expect(runningHead).toHaveBeenCalledWith("acme/review-agent", 7, tx);
    expect(calls).toEqual([
      `GET /repos/acme/review-agent/commits/${head}/check-runs?check_name=Review%20Agent&filter=all&per_page=100`,
      "POST /repos/acme/review-agent/check-runs",
      "compact",
      "send",
    ]);
    expect(bodies).toEqual([
      {
        name: "Review Agent",
        head_sha: head,
        status: "queued",
        started_at: expect.any(String),
        output: {
          title: "Queued: waiting for the review of ccccccc",
          summary: expect.stringContaining("running on `ccccccc`"),
        },
      },
    ]);
  });

  // The skip of a superseded push reads which PR sent each review.
  it("records each sent review request, with whether a push started it", async () => {
    vi.mocked(recordRequest).mockClear();
    const { calls, deliveries } = github();

    await deliveries.send("Pull request synchronize: #7 x", options());
    await deliveries.send("Pull request labeled: #7 x", options());
    await deliveries.send("Why?", options("review_thread"));

    const request = { repo: "acme/review-agent", pr: 7, headSha: head };
    expect(vi.mocked(recordRequest).mock.calls).toEqual([
      [tx, { ...request, push: true }],
      [tx, { ...request, push: false }],
    ]);
    expect(calls.at(-1)).toBe("send");
  });

  it("records no request when the send fails, and still sends when the record fails", async () => {
    vi.mocked(recordRequest).mockClear();
    const failed = github({
      send: async () => {
        throw new Error("offline");
      },
    });
    await expect(
      failed.deliveries.send("Pull request synchronize: #7 x", options()),
    ).rejects.toThrow("offline");
    expect(recordRequest).not.toHaveBeenCalled();

    vi.mocked(recordRequest).mockRejectedValueOnce(new Error("db"));
    const { calls, bodies, deliveries } = github();
    await deliveries.send("Pull request synchronize: #7 x", options());
    expect(calls).toContain("send");
    // The queued run stays queued for its review.
    expect(bodies).toHaveLength(1);
  });

  it("posts no check for a thread reply or a delivery without the PR's block", async () => {
    const { calls, deliveries } = github();

    await deliveries.send("Why?", options("review_thread"));
    await deliveries.send(
      "Pull request opened: #7",
      options("pull_request", [context[0], GITHUB_CONTEXT_END]),
    );

    expect(calls).toEqual(["compact", "send", "compact", "send"]);
  });

  it("queues a re-review of a head that an earlier review concluded", async () => {
    const posted: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (!init?.method) {
        return Response.json({
          check_runs: [
            { id: 5, status: "completed", app: { slug: "review-agent" } },
          ],
        });
      }
      posted.push(JSON.parse(String(init.body)));
      return Response.json({ id: 9 });
    });
    const from = (() => ({
      compact: async () => ({ deliveryId: "d", sessionId: "s" }),
      send: async () => ({}),
    })) as unknown as ChannelFrom<GitHubChannelState>;

    await freshTurns(
      from,
      serialLock(),
    )("repo:1:pull:7").send("Re-review", options());

    expect(posted).toEqual([
      expect.objectContaining({ head_sha: head, status: "queued" }),
    ]);
  });

  it("posts one queued check for two deliveries of one head under the PR's lock", async () => {
    // GitHub's check runs on the head. Each post adds a queued run.
    const runs: { id: number; status: string; app: { slug: string } }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (!init?.method) return Response.json({ check_runs: [...runs] });
      if (init.method === "PATCH") return Response.json({ id: runs.length });
      runs.push({
        id: runs.length + 1,
        status: "queued",
        app: { slug: "review-agent" },
      });
      return Response.json({ id: runs.length });
    });
    const from = (() => ({
      compact: async () => ({ deliveryId: "d", sessionId: "s" }),
      send: async () => ({}),
    })) as unknown as ChannelFrom<GitHubChannelState>;
    const deliveries = freshTurns(from, serialLock())("repo:1:pull:7");

    await Promise.all([
      deliveries.send("Pull request opened: #7", options()),
      deliveries.send("Pull request labeled: #7", options()),
    ]);

    expect(runs).toHaveLength(1);
  });

  // F10: a review now waits behind the shared run, so the action must not take
  // it.
  it("renews a queued check that it shares and marks it as sent after the send", async () => {
    const patches: unknown[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      if (init?.method) {
        patches.push(JSON.parse(String(init.body)));
        return Response.json({ id: 41 });
      }
      return Response.json({
        check_runs: [
          {
            id: 41,
            status: "queued",
            external_id: "open-review-unsent",
            app: { slug: "review-agent" },
          },
        ],
      });
    });
    const from = (() => ({
      compact: async () => ({ deliveryId: "d", sessionId: "s" }),
      send: async () => ({}),
    })) as unknown as ChannelFrom<GitHubChannelState>;

    await freshTurns(
      from,
      serialLock(),
    )("repo:1:pull:7").send("Pull request synchronize: #7", options());

    expect(patches).toEqual([
      { started_at: expect.any(String), external_id: "open-review-sent" },
    ]);
  });

  it("keeps a queued check that another accepted review owns when a send fails", async () => {
    const patched: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (init?.method) {
        patched.push(url.replace("https://api.github.com", ""));
        return Response.json({ id: 41 });
      }
      return Response.json({
        check_runs: [
          { id: 41, status: "queued", app: { slug: "review-agent" } },
        ],
      });
    });
    const from = (() => ({
      compact: async () => ({ deliveryId: "d", sessionId: "s" }),
      send: async () => {
        throw new Error("Could not send");
      },
    })) as unknown as ChannelFrom<GitHubChannelState>;

    await expect(
      freshTurns(
        from,
        serialLock(),
      )("repo:1:pull:7").send(
        "Pull request open_review_requested: #7",
        options(),
      ),
    ).rejects.toThrow("Could not send");

    expect(patched).toEqual([]);
  });

  it("passes the queued check when the history cannot be dropped or the review cannot be sent", async () => {
    for (const failing of ["compact", "send"] as const) {
      const fail = async () => {
        throw new Error(`Could not ${failing}`);
      };
      vi.mocked(latestReviewsOf).mockClear();
      const { calls, bodies, deliveries } = github({ [failing]: fail });

      await expect(deliveries.send("Re-review", options())).rejects.toThrow(
        `Could not ${failing}`,
      );

      expect(calls.slice(-2)).toEqual([
        failing,
        "PATCH /repos/acme/review-agent/check-runs/41",
      ]);
      expect(bodies).toEqual([
        expect.objectContaining({
          status: "queued",
          output: expect.objectContaining({
            title: "Queued: waiting for the reviewer to start",
          }),
        }),
        expect.objectContaining({
          status: "completed",
          conclusion: "neutral",
          output: expect.objectContaining({
            title: "No review result (not started)",
          }),
        }),
      ]);
      // The head's latest review concludes again after the lock, on a
      // connection of its own, so a re-review that fails keeps its block.
      expect(vi.mocked(latestReviewsOf).mock.calls).toEqual([
        ["acme/review-agent", [head]],
      ]);
    }
  });
});

describe("a review that the admin starts", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const repository = {
    id: 3,
    name: "web",
    full_name: "acme/web",
    owner: { login: "acme" },
  };

  const waitingRun = {
    id: 41,
    status: "queued",
    started_at: new Date().toISOString(),
    app: { slug: "review-agent" },
  };

  // Sends the admin's delivery through the channel's webhook route, and
  // returns the channel's answer with each GitHub call and each send.
  // `whileWaiting` gives the head's runs after the delivery waited for the
  // PR's result lock, and the database does not give the `missing` lock.
  const sendLock = {
    lock: "send",
    transaction: (run: (tx: unknown) => unknown) => run(sendLock),
  } as unknown as Db;
  const savepoint = { lock: "result, savepoint" };
  const resultLock = {
    transaction: (run: (tx: unknown) => unknown) => run(savepoint),
  } as unknown as Db;
  async function deliver({
    runs = [] as unknown[],
    prRead = 200,
    checkWrite = 200,
    savedAnyway = false,
    recoveryRead = 200,
    markWrite = 200,
    send = async () => {},
    action = OPEN_REVIEW_ACTION as string,
    before = undefined as string | undefined,
    whileWaiting = undefined as unknown[] | undefined,
    missing = undefined as "send" | "result" | undefined,
  } = {}) {
    let headRuns = runs;
    let lost = false;
    let held = false;
    vi.mocked(inOrder).mockImplementation(async (_repo, _pr, run) =>
      run(sendLock, missing !== "send"),
    );
    vi.mocked(concludeInOrder).mockImplementation(async (_repo, _pr, run) => {
      headRuns = whileWaiting ?? headRuns;
      held = true;
      const result = await run(resultLock, missing !== "result");
      held = false;
      return result;
    });
    const calls: string[] = [];
    const bodies: unknown[] = [];
    const heldAtWrite: boolean[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = url.replace("https://api.github.com", "");
      calls.push(`${init?.method ?? "GET"} ${path}`);
      if (init?.body) {
        const body = JSON.parse(String(init.body));
        if (body.external_id === "open-review-sent" && markWrite !== 200) {
          return new Response("down", { status: markWrite });
        }
        if (checkWrite !== 200) {
          if (savedAnyway) {
            headRuns = [{ ...waitingRun, ...body }];
            lost = true;
          }
          return new Response("down", { status: checkWrite });
        }
        bodies.push(body);
        heldAtWrite.push(held);
        headRuns =
          init.method === "PATCH"
            ? headRuns.map((r) => Object.assign({}, r, body))
            : [{ ...waitingRun, ...body }];
        return Response.json({ id: 41 });
      }
      if (path.includes("/check-runs?")) {
        if (lost && recoveryRead !== 200) {
          return new Response("down", { status: recoveryRead });
        }
        return Response.json({ check_runs: headRuns });
      }
      if (path.includes("/compare/")) return Response.json({ files: [] });
      if (prRead !== 200) return new Response("down", { status: prRead });
      return Response.json({
        number: 7,
        title: "A change",
        head: { sha: head, ref: "feature" },
        base: { sha: base, ref: "main" },
      });
    });
    const sends: {
      address: string;
      message: unknown;
      options: { context: string[] };
    }[] = [];
    const from = (address: string) => ({
      compact: async () => {
        calls.push("compact");
        return { status: "accepted", sessionId: "s" };
      },
      send: async (message: unknown, options: { context: string[] }) => {
        await send();
        sends.push({ address, message, options });
      },
    });
    const route = channel.routes[0] as unknown as {
      handler: (request: Request, args: unknown) => Promise<Response>;
    };
    const waitUntil = vi.fn();
    const response = await route.handler(
      new Request("https://agent.test/eve/v1/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "d1",
        },
        body: JSON.stringify({
          action,
          before,
          repository,
          sender: { login: "robin", type: "User" },
          pull_request: {
            number: 7,
            title: "A change",
            head: { sha: head, ref: "feature" },
            base: { sha: base, ref: "main", repo: repository },
          },
        }),
      }),
      { from, waitUntil },
    );
    if (action !== OPEN_REVIEW_ACTION) {
      // Eve answers a webhook first and dispatches after the answer.
      await Promise.all(waitUntil.mock.calls.map(([work]) => work));
      return {
        review: null,
        calls,
        bodies,
        heldAtWrite,
        sends,
        runs: headRuns,
      };
    }
    // The answer comes after the dispatch, so the route leaves nothing to it.
    expect(waitUntil).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    const { review } = (await response.json()) as { review: string };
    return { review, calls, bodies, heldAtWrite, sends, runs: headRuns };
  }

  it("runs as a webhook's review of the head, answers started, and posts no comment", async () => {
    const { review, calls, bodies, sends } = await deliver();

    expect(review).toBe("started");
    expect(sends).toHaveLength(1);
    expect(sends[0].address).toBe("repo:3:pull:7");
    expect(sends[0].options.context.at(-1)).toBe(GITHUB_CONTEXT_END);
    expect(
      reviewTarget(
        sends[0].options.context.map((content) => ({
          role: "user" as const,
          content,
        })),
        "channel:github",
      ),
    ).toEqual({ repo: "acme/web", base, head, pr: 7 });
    expect(calls).toContain("compact");
    // The only writes are the channel's own queued check and its sent mark.
    expect(
      calls.filter((c) => !c.startsWith("GET") && c !== "compact"),
    ).toEqual([
      "POST /repos/acme/web/check-runs",
      "PATCH /repos/acme/web/check-runs/41",
    ]);
    expect(bodies).toEqual([
      expect.objectContaining({
        status: "queued",
        external_id: "open-review-unsent",
      }),
      { started_at: expect.any(String), external_id: "open-review-sent" },
    ]);
  });

  it("sends nothing for a head that has a review or a queued run", async () => {
    const waiting = await deliver({ runs: [waitingRun] });
    expect(waiting.review).toBe("taken");
    expect(waiting.sends).toEqual([]);
    expect(waiting.bodies).toEqual([]);

    vi.mocked(headReviewed).mockResolvedValueOnce(true);
    const reviewed = await deliver();
    expect(reviewed.review).toBe("taken");
    expect(reviewed.sends).toEqual([]);
    expect(reviewed.bodies).toEqual([]);
    // The read runs on the lock's transaction, so a full pool cannot stall it.
    expect(headReviewed).toHaveBeenLastCalledWith(
      "acme/web",
      7,
      head,
      expect.anything(),
    );
  });

  // A clean CLI review of the head's tree and base takes the place of
  // the PR review that a PR event would start.
  it("starts no PR review for a PR event whose head a clean CLI review concludes", async () => {
    vi.mocked(gateFor).mockResolvedValue(DEFAULT_GATE);
    vi.mocked(concludeFromCli).mockResolvedValueOnce("cli-review-1");
    const concluded = await deliver({ action: "opened" });
    expect(concluded.sends).toEqual([]);
    expect(concluded.calls).not.toContain("compact");
    // The channel passes what its link of the PR's CLI reviews compared, and
    // null when that link failed. An opened PR replaced no head.
    expect(concludeFromCli).toHaveBeenLastCalledWith(
      "acme/web",
      7,
      head,
      null,
      null,
    );
    // A push names the head that it replaced, and a review of that head can
    // still wait. A value that is not a commit SHA is dropped.
    const older = "9".repeat(40);
    await deliver({ action: "synchronize", before: older });
    expect(concludeFromCli).toHaveBeenLastCalledWith(
      "acme/web",
      7,
      head,
      null,
      older,
    );
    await deliver({ action: "synchronize", before: "main" });
    expect(concludeFromCli).toHaveBeenLastCalledWith(
      "acme/web",
      7,
      head,
      null,
      null,
    );

    // Without one, the event starts its review.
    const reviewed = await deliver({ action: "opened" });
    expect(reviewed.sends).toHaveLength(1);

    // The admin's request is a person's request for a PR review.
    vi.mocked(concludeFromCli).mockClear();
    expect((await deliver()).review).toBe("started");
    expect(concludeFromCli).not.toHaveBeenCalled();
    vi.mocked(gateFor).mockResolvedValue({ skip: null } as never);
  });

  it("answers taken for a head whose check a clean CLI review concluded", async () => {
    const concluded = await deliver({
      runs: [
        {
          id: 40,
          status: "completed",
          external_id: "cli-review:c597de6c-949b-4367-841a-e98db01fcfef",
          app: { slug: "review-agent" },
        },
      ],
    });
    expect(concluded.review).toBe("taken");
    expect(concluded.sends).toEqual([]);
    expect(concluded.bodies).toEqual([]);
  });

  it("keeps a CLI review's check on a head that a setting leaves without a review", async () => {
    const paused = { ...DEFAULT_GATE, skip: "paused" as const };
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    const line = () =>
      logged.mock.calls
        .map(([text]) => JSON.parse(String(text)))
        .findLast((entry) => entry.event === "github.pull_request");

    vi.mocked(gateFor).mockResolvedValueOnce(paused);
    const kept = await deliver({
      action: "opened",
      runs: [
        {
          id: 40,
          status: "completed",
          external_id: "cli-review:c597de6c-949b-4367-841a-e98db01fcfef",
          app: { slug: "review-agent" },
        },
      ],
    });
    expect(kept.bodies).toEqual([]);
    // The line says that the head got no `Not reviewed` check.
    expect(line()).toMatchObject({ skipped: "paused", unreviewed: null });

    vi.mocked(gateFor).mockResolvedValueOnce(paused);
    const posted = await deliver({ action: "opened" });
    expect(posted.bodies).toMatchObject([
      { conclusion: "neutral", output: { title: "Not reviewed: paused" } },
    ]);
    expect(line()).toMatchObject({ skipped: "paused", unreviewed: "paused" });
    logged.mockRestore();
  });

  // A review or a gate change writes the block after the delivery chose its
  // reason and before it has the PR's result lock.
  describe("a head whose review blocks it while a Not reviewed delivery waits", () => {
    const block = {
      id: 40,
      status: "completed",
      conclusion: "failure",
      app: { slug: "review-agent" },
    };
    const clean = { ...block, conclusion: "success" };
    const waits = { ...waitingRun, conclusion: null };
    const blocked = (missing?: "send" | "result", whileWaiting = [block]) =>
      deliver({ action: "synchronize", whileWaiting, missing });
    const passed = {
      bodies: [{ conclusion: "neutral" }],
      heldAtWrite: [true],
    };

    const blocking = { ...DEFAULT_GATE, mode: "blocking" as const };
    const budget = { ...blocking, skip: "budget" as const };
    const mentions = { ...blocking, policy: "mentions" as const };
    const paused = {
      ...DEFAULT_GATE,
      skip: "paused" as const,
      mode: "paused" as const,
    };
    // Review 1 owns run 40, with one undismissed finding. Review 2 is a later
    // clean review of the same commit in another PR.
    const review = (severity: "high" | "medium", dismissed = false) => {
      const found = {
        "review-1": [{ severity, dismissed }],
        "review-2": [],
      };
      vi.mocked(checkReports).mockImplementation(
        async (ids) =>
          ids.map((id) => ({
            report: { findings: found[id as keyof typeof found] },
          })) as never,
      );
    };
    beforeEach(() => {
      vi.mocked(resultsOfHead).mockImplementation(async () => [
        "review-2",
        "review-1",
      ]);
      review("high");
    });
    afterEach(() => {
      vi.mocked(resultsOfHead).mockImplementation(async () => []);
      // A case without a failed run reads no gate, so its answer is left over.
      vi.mocked(readGate).mockReset();
      vi.mocked(checkReports).mockImplementation(async () => []);
    });

    // hiddenRun copies a block onto the clean review's newer run.
    it.each([
      ["keeps a block after a clean run", [{ ...clean, id: 39 }, block], 0],
      ["keeps a block on the clean run", [block, { ...block, id: 41 }], 0],
      ["passes a newer clean run", [block, { ...clean, id: 41 }], 1],
    ])("%s when two PRs share the head", async (_what, runs, writes) => {
      vi.mocked(gateFor).mockResolvedValueOnce(mentions);
      vi.mocked(readGate).mockResolvedValueOnce(mentions);

      const { bodies } = await blocked(undefined, runs);

      expect(bodies).toHaveLength(writes);
    });

    // A gate change concludes the open heads only, so a head that a push
    // returns to can show a block that the settings ended.
    it.each([
      [
        "the gate is advisory",
        { ...mentions, mode: "advisory" as const },
        "high",
        false,
      ],
      ["the finding is below the blocking severity", budget, "medium", false],
      ["the finding is dismissed", mentions, "high", true],
    ] as const)(
      "passes the head of an old block when %s",
      async (_why, gate, severity, dismissed) => {
        review(severity, dismissed);
        vi.mocked(gateFor).mockResolvedValueOnce(gate);
        vi.mocked(readGate).mockResolvedValueOnce(gate);

        expect(await blocked()).toMatchObject(passed);
      },
    );

    // A re-review that failed copied the earlier block, and it has no result.
    it.each([
      ["keeps", "blocks", mentions, 0],
      ["passes", "is advisory", { ...mentions, mode: "advisory" as const }, 1],
    ])(
      "%s a block without a review result while the gate %s",
      async (_verb, _gate, gate, writes) => {
        vi.mocked(checkReports).mockImplementation(async () => []);
        vi.mocked(gateFor).mockResolvedValueOnce(gate);
        vi.mocked(readGate).mockResolvedValueOnce(gate);

        expect((await blocked()).bodies).toHaveLength(writes);
      },
    );

    it.each([
      ["a review concludes under a spent budget", budget, budget],
      ["a review concludes under mentions", mentions, mentions],
      ["a gate change ends a pause", paused, blocking],
    ])(
      "keeps the block as the newest run when %s",
      async (_why, chosen, now) => {
        vi.mocked(gateFor).mockResolvedValueOnce(chosen);
        vi.mocked(readGate).mockResolvedValueOnce(now);

        const { runs, bodies } = await blocked();

        expect(bodies).toEqual([]);
        expect(runs).toEqual([block]);
        // The result lock comes second, on the send lock's connection, and the
        // settings read uses a savepoint of it.
        expect(concludeInOrder).toHaveBeenLastCalledWith(
          "acme/web",
          7,
          expect.any(Function),
          sendLock,
        );
        expect(readGate).toHaveBeenLastCalledWith("acme/web", savepoint);
      },
    );

    // GitHub reads the runs, so a review record alone keeps nothing.
    it.each([
      ["GitHub deleted the review's check", []],
      ["a clean review's head has a queued run", [clean, waits]],
    ])("passes the head when %s", async (_why, runs) => {
      vi.mocked(gateFor).mockResolvedValueOnce(mentions);
      vi.mocked(readGate).mockResolvedValueOnce(mentions);

      expect(await blocked(undefined, runs as never)).toMatchObject(passed);
    });

    it("keeps the block and the queued run of the review that can clear it", async () => {
      vi.mocked(gateFor).mockResolvedValueOnce(mentions);
      vi.mocked(readGate).mockResolvedValueOnce(mentions);

      const { bodies } = await blocked(undefined, [block, waits] as never);

      expect(bodies).toEqual([]);
    });

    it.each(["off", "paused"] as const)(
      "passes the head while reviews are %s, because no review blocks then",
      async (skip) => {
        const gate = skip === "off" ? { ...blocking, skip } : paused;
        vi.mocked(gateFor).mockResolvedValueOnce(gate);
        vi.mocked(readGate).mockResolvedValueOnce(gate);

        expect(await blocked()).toMatchObject(passed);
      },
    );

    it("passes the head when the settings cannot be read under the lock", async () => {
      vi.mocked(gateFor).mockResolvedValueOnce(budget);
      vi.mocked(readGate).mockRejectedValueOnce(new Error("offline"));

      expect(await blocked()).toMatchObject(passed);
    });

    it.each(["send", "result"] as const)(
      "passes the head when the database cannot give the %s lock",
      async (missing) => {
        vi.mocked(gateFor).mockResolvedValueOnce(budget);

        expect(await blocked(missing)).toMatchObject(passed);
      },
    );
  });

  it("renews an abandoned queued check, so a second request starts nothing", async () => {
    const hourAgo = new Date(Date.now() - 61 * 60_000).toISOString();
    const first = await deliver({
      runs: [{ ...waitingRun, started_at: hourAgo }],
    });

    expect(first.review).toBe("started");
    expect(first.sends).toHaveLength(1);
    expect(first.bodies[0]).toEqual(
      expect.objectContaining({
        status: "queued",
        external_id: "open-review-unsent",
      }),
    );
    expect((first.bodies[0] as { started_at: string }).started_at).not.toBe(
      hourAgo,
    );

    const second = await deliver({ runs: first.runs });
    expect(second.review).toBe("taken");
    expect(second.sends).toEqual([]);
    expect(second.bodies).toEqual([]);
  });

  it("sends nothing when it cannot renew an abandoned queued check", async () => {
    const hourAgo = new Date(Date.now() - 61 * 60_000).toISOString();
    const { review, sends } = await deliver({
      runs: [{ ...waitingRun, started_at: hourAgo }],
      checkWrite: 503,
    });

    expect(review).toBe("unstarted");
    expect(sends).toEqual([]);
  });

  it("starts the review when GitHub saved the queued check but lost the response", async () => {
    const { review, sends } = await deliver({
      checkWrite: 503,
      savedAnyway: true,
    });

    expect(review).toBe("started");
    expect(sends).toHaveLength(1);
  });

  it("can start the review after a lost response and a failed read leave an unsent check", async () => {
    const lost = await deliver({
      checkWrite: 503,
      savedAnyway: true,
      recoveryRead: 503,
    });
    expect(lost.review).toBe("unstarted");
    expect(lost.sends).toEqual([]);

    // While the request could still be running, the check holds the head.
    const soon = await deliver({ runs: lost.runs });
    expect(soon.review).toBe("taken");

    const sixMinutesAgo = new Date(Date.now() - 6 * 60_000).toISOString();
    const later = await deliver({
      runs: [{ ...(lost.runs[0] as object), started_at: sixMinutesAgo }],
    });
    expect(later.review).toBe("started");
    expect(later.sends).toHaveLength(1);
  });

  it("keeps a sent review when its sent mark fails", async () => {
    const { review, sends } = await deliver({ markWrite: 503 });

    expect(review).toBe("started");
    expect(sends).toHaveLength(1);
  });

  it("sends nothing when it cannot post the queued check that stops a second request", async () => {
    const { review, calls, sends } = await deliver({ checkWrite: 503 });

    expect(review).toBe("unstarted");
    expect(sends).toEqual([]);
    expect(calls).not.toContain("compact");
  });

  it("posts no check when a setting stops the request, so a finished review stays visible", async () => {
    vi.mocked(gateFor).mockResolvedValueOnce({
      policy: "every_push",
      skip: "budget",
      mode: "blocking",
      blockSeverity: "high",
      prReviewLimit: null,
    });

    const { review, bodies, sends } = await deliver();

    expect(review).toBe("unstarted");
    expect(sends).toEqual([]);
    expect(bodies).toEqual([]);
  });

  it("leaves no check behind when the channel cannot read the PR or the settings", async () => {
    const unread = await deliver({ prRead: 503 });
    expect(unread.review).toBe("unstarted");
    expect(unread.sends).toEqual([]);
    expect(unread.bodies).toEqual([]);

    vi.mocked(gateFor).mockResolvedValueOnce(null);
    const noGate = await deliver();
    expect(noGate.review).toBe("unstarted");
    expect(noGate.sends).toEqual([]);
    expect(noGate.bodies).toEqual([]);
  });

  it("answers unstarted and passes its queued check when the send fails", async () => {
    const { review, calls, bodies } = await deliver({
      send: async () => {
        throw new Error("Could not send");
      },
    });

    expect(review).toBe("unstarted");
    expect(calls).toContain("PATCH /repos/acme/web/check-runs/41");
    expect(bodies.at(-1)).toEqual(
      expect.objectContaining({
        conclusion: "neutral",
        output: expect.objectContaining({
          title: "No review result (not started)",
        }),
      }),
    );
  });
});

describe("endPullRequestSessions", () => {
  const repository = { fullName: "acme/shop", id: 42 };
  // A session for the PR and for thread 11, none for thread 12.
  const sessions = new Set([
    "repo:42:pull:7",
    "repo:42:pull:7:review-comment:11",
  ]);
  const ended: string[] = [];
  const from = ((address: string) =>
    ({
      end: async () => {
        ended.push(address);
        if (!sessions.has(address))
          throw new SessionNotActiveError({ reason: "not-found" } as never);
        return { deliveryId: "d", sessionId: `s-${address}` };
      },
    }) as unknown as ChannelSource<GitHubChannelState>) as ChannelFrom<GitHubChannelState>;
  const threads = (async () =>
    new Map([
      [11, {}],
      [12, {}],
    ])) as unknown as typeof prThreads;

  afterEach(() => {
    ended.length = 0;
  });

  it("counts the sessions that ended", async () => {
    expect(await endPullRequestSessions(from, repository, 7, threads)).toBe(2);
    expect(ended).toHaveLength(3);
  });

  it("uses Eve's addresses for a PR and a review thread", () => {
    const state = {
      repositoryId: 42,
      pullRequestNumber: 7,
      issueNumber: null,
      reviewThreadRootCommentId: 11,
    } as GitHubChannelState;
    expect(
      continuationTokenFromState({
        ...state,
        conversationKind: "pull_request",
      }),
    ).toBe("repo:42:pull:7");
    expect(
      continuationTokenFromState({
        ...state,
        conversationKind: "review_thread",
      }),
    ).toBe("repo:42:pull:7:review-comment:11");
  });

  it("ends the PR's session and returns null when the threads cannot be read", async () => {
    const unread = (async () => {
      throw new Error("GraphQL 502");
    }) as unknown as typeof prThreads;
    expect(
      await endPullRequestSessions(from, repository, 7, unread),
    ).toBeNull();
    expect(ended).toEqual(["repo:42:pull:7"]);
  });

  it("reads the threads again after one failed read", async () => {
    let reads = 0;
    const flaky = (async () => {
      if (reads++ === 0) throw new Error("GraphQL 502");
      return new Map([[11, {}]]);
    }) as unknown as typeof prThreads;
    expect(await endPullRequestSessions(from, repository, 7, flaky)).toBe(2);
    expect(ended).toEqual([
      "repo:42:pull:7",
      "repo:42:pull:7:review-comment:11",
    ]);
  });
});

describe("earlierReviews", () => {
  // The auth that defaultGitHubAuth gives the session from the webhook.
  const auth = {
    attributes: {
      repository: "acme/review-agent",
      repository_id: "1",
    },
    authenticator: "github-webhook",
    principalId: "github:5",
    principalType: "user",
  };

  it("reads a GitHub PR session's reviewed heads, earlier findings and replies for the repository that its auth names", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return Response.json([
        {
          user: { type: "User", login: "a" },
          created_at: "t",
          body: "1. Fixed.",
        },
      ]);
    });

    // Eve's createChannelAddress stores `${channelName}:${continuationToken}`.
    const text = await earlierReviews("github:repo:1:pull:7", auth);

    expect(earlierFindings).toHaveBeenCalledWith("acme/review-agent", 7);
    expect(reviewedHeads).toHaveBeenCalledWith("acme/review-agent", 7);
    expect(urls).toEqual([
      "https://api.github.com/repos/acme/review-agent/issues/7/comments?per_page=100&page=1",
    ]);
    expect(text).toContain(
      `<review head="${"c".repeat(40)}" at="t">\nNo defect.\n</review>`,
    );
    expect(text).toContain("--- a at t\n1. Fixed.");
  });

  // One finding thread: the agent's finding, another bot's reply, a person's
  // reply, and the agent's earlier answer.
  const comment = (id: number, login: string, type: string, body: string) => ({
    databaseId: id,
    author: { login, __typename: type },
    body,
    createdAt: `t${id}`,
  });
  const root = comment(9, "review-agent", "Bot", "finding");
  const threads = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "T_1",
                isResolved: false,
                first: { nodes: [root] },
                newest: {
                  nodes: [
                    root,
                    comment(10, "other-reviewer", "Bot", "Another bot says."),
                    comment(11, "a", "User", "@review-agent It is guarded."),
                    comment(12, "review-agent", "Bot", "The guard misses x."),
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };

  it("gives a reply in a review thread that thread, with the agent's earlier answers", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/pulls/comments/9")) {
        return Response.json({
          body: "**Medium** · `a.ts:4`: The guard misses a case.",
          path: "a.ts",
          line: 4,
          original_line: 4,
          commit_id: "c".repeat(40),
          created_at: "t0",
          user: { login: "review-agent[bot]" },
        });
      }
      return Response.json(threads);
    });

    const text = await earlierReviews(
      "github:repo:1:pull:7:review-comment:9",
      auth,
    );

    expect(text).toContain(
      "This turn answers a reply in a review thread on PR #7.",
    );
    expect(text).toContain('<review_thread path="a.ts" line="4"');
    expect(text).toContain(
      "--- review-agent[bot] at t0 (first comment)\n**Medium**",
    );
    expect(text).toContain("--- a at t11\n@review-agent It is guarded.");
    expect(text).toContain(
      "--- review-agent at t12 (your earlier answer)\nThe guard misses x.",
    );
    expect(text).not.toContain("Another bot says.");
  });

  it.each([null, "review-agent[bot]", "casey"])(
    "gives a review the thread resolver %s and only replies by people",
    async (resolvedBy) => {
      vi.mocked(earlierFindings).mockResolvedValueOnce([
        {
          refs: [1],
          reports: [
            { head: "a".repeat(40), number: 1, location: "a.ts:4", at: "t0" },
          ],
          severity: "medium",
          location: "a.ts:4",
          claim: "The guard misses a case.",
          failure: "A bad input passes.",
          status: "open",
          fixedAt: null,
          commentIds: [9],
        },
      ]);
      vi.stubGlobal("fetch", async (url: string) =>
        Response.json(
          url.endsWith("/graphql")
            ? {
                data: {
                  repository: {
                    pullRequest: {
                      reviewThreads: {
                        ...threads.data.repository.pullRequest.reviewThreads,
                        nodes:
                          threads.data.repository.pullRequest.reviewThreads.nodes.map(
                            (t) => ({
                              ...t,
                              isResolved: true,
                              resolvedBy: resolvedBy
                                ? { login: resolvedBy }
                                : null,
                            }),
                          ),
                      },
                    },
                  },
                },
              }
            : [],
        ),
      );

      const text = await earlierReviews("github:repo:1:pull:7", auth);

      expect(text).toContain(
        `  Thread: resolved by ${resolvedBy ?? "unknown"}.\n  --- a at t11 in the thread\n  @review-agent It is guarded.`,
      );
      expect(text).not.toContain("The guard misses x.");
    },
  );

  // The continuation token and the auth both come from Eve. A session whose
  // auth names another repository ID reads nothing.
  it("reads nothing when the session's auth names another repository", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const text = await earlierReviews("github:repo:2:pull:7", auth);

    expect(text).toContain("could not be read");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives other sessions nothing", async () => {
    expect(await earlierReviews(undefined)).toBeNull();
    expect(await earlierReviews("eve:session-1")).toBeNull();
  });

  it.each(["failed", "missing"])(
    "marks a known thread unknown when its read is %s",
    async (read) => {
      vi.mocked(earlierFindings).mockResolvedValueOnce([
        {
          refs: [1],
          reports: [],
          severity: "medium",
          location: "a.ts:4",
          claim: "Defect",
          failure: "Impact",
          fix: "Repair owner",
          sourceHead: "a".repeat(40),
          status: "open",
          fixedAt: null,
          commentIds: [9],
        },
      ]);
      vi.stubGlobal("fetch", async (url: string) => {
        if (url.endsWith("/graphql")) {
          if (read === "failed") throw new Error("Unavailable");
          return Response.json({
            data: {
              repository: {
                pullRequest: {
                  reviewThreads: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [],
                  },
                },
              },
            },
          });
        }
        return Response.json([]);
      });
      const text = await earlierReviews("github:repo:1:pull:7", auth);
      expect(text).toContain("Thread context unknown for comment IDs 9");
      expect(text).toContain("Repair owner");
      expect(text).not.toContain("Thread: resolved");
    },
  );

  it("keeps stored findings and reviewed heads when timeline replies fail", async () => {
    vi.mocked(earlierFindings).mockResolvedValueOnce([
      {
        refs: [1],
        reports: [],
        severity: "medium",
        location: "a.ts:4",
        claim: "Stored defect",
        failure: "Impact",
        fix: "Stored repair",
        sourceHead: "a".repeat(40),
        status: "open",
        fixedAt: null,
      },
    ]);
    vi.stubGlobal("fetch", async () => {
      throw new Error("Timeline unavailable");
    });
    const text = await earlierReviews("github:repo:1:pull:7", auth);
    expect(text).toContain("Stored repair");
    expect(text).toContain(`<review head="${"c".repeat(40)}"`);
    expect(text).toContain("Timeline replies unknown");
    expect(text).not.toContain("no earlier findings");
  });

  it("does not invent empty history when the database read fails", async () => {
    vi.mocked(earlierFindings).mockRejectedValueOnce(
      new Error("Database unavailable"),
    );
    vi.stubGlobal("fetch", async () => Response.json([]));
    expect(await earlierReviews("github:repo:1:pull:7", auth)).toContain(
      "without inventing empty history",
    );
  });
});

describe("installedRepo", () => {
  const pages = [
    Array.from({ length: 100 }, (_, i) => ({ full_name: `acme/r${i}` })),
    [{ full_name: "acme/Shop" }],
  ];
  const urls: string[] = [];
  const installation = async (url: string) => {
    urls.push(url);
    return Response.json({ repositories: pages[urls.length - 1] ?? [] });
  };

  it("finds the repository on any page of the installation and keeps GitHub's name", async () => {
    urls.length = 0;
    vi.stubGlobal("fetch", installation);

    expect(await installedRepo("acme/shop")).toBe("acme/Shop");
    expect(urls).toEqual([
      "https://api.github.com/installation/repositories?per_page=100&page=1",
      "https://api.github.com/installation/repositories?per_page=100&page=2",
    ]);
  });

  // The installation token reads a public repository outside the
  // installation, so only the installation's list counts.
  it("gives null for a repository outside the installation", async () => {
    urls.length = 0;
    vi.stubGlobal("fetch", installation);

    expect(await installedRepo("vercel/next.js")).toBeNull();
    expect(urls.every((u) => u.includes("/installation/repositories"))).toBe(
      true,
    );
  });

  // The installation on the repository's owner, not the connector's
  // default installation.
  it("lists the repositories of the installation on the repository's owner", async () => {
    const auths: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      auths.push(new Headers(init?.headers).get("authorization"));
      return Response.json({ repositories: [{ full_name: "acme/web" }] });
    });

    expect(await installedRepo("acme/web")).toBe("acme/web");
    expect(auths).toEqual(["Bearer token:acme/*"]);
  });

  it("gives null when the GitHub App has no installation on the owner", async () => {
    getToken.mockRejectedValueOnce(
      new ConnectorInstallationRequiredError("App authorization required"),
    );
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    expect(await installedRepo("vercel/next.js")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws when GitHub cannot list the installation's repositories", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));

    await expect(installedRepo("acme/shop")).rejects.toThrow("returned 401");
  });
});

// Every GitHub call uses the token of the repository that it targets.
describe("GitHub tokens", () => {
  const authorizations = () => {
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({ id: 12, data: {} });
    });
    return calls;
  };

  it("calls each repository with that repository's token", async () => {
    const calls = authorizations();

    await githubRead("/repos/acme/web/pulls/1");
    await githubWrite("POST", "/repos/acme/api/check-runs", {});
    await githubGraphql("other/site", "query { viewer { login } }", {});

    expect(calls.map((c) => c.auth)).toEqual([
      "Bearer token:acme/web",
      "Bearer token:acme/api",
      "Bearer token:other/site",
    ]);
  });

  it("gives the fields that GitHub could read only to a partial query", async () => {
    const data = { repository: { p1: { title: "One" }, p2: null } };
    vi.stubGlobal("fetch", async () =>
      Response.json({ data, errors: [{ message: "No pull request 2" }] }),
    );
    const read = (partial: boolean) =>
      githubGraphql("acme/web", "query { repository }", {}, { partial });

    expect(await read(true)).toEqual(data);
    await expect(read(false)).rejects.toThrow("No pull request 2");
  });

  // A token request without a repository name reaches the whole installation.
  it("refuses a malformed repository instead of minting an owner-wide token", async () => {
    getToken.mockClear();

    for (const token of [installationToken, sandboxToken]) {
      for (const repo of ["", "web", "acme/", "/web", "acme/web/x"]) {
        await expect(token(repo)).rejects.toThrow("is not a repository");
      }
    }
    expect(getToken).not.toHaveBeenCalled();
  });

  // PR code can send requests while a sandbox's firewall adds a token.
  it("asks for read access to one repository's contents for a sandbox, and for no permission for a server call", async () => {
    getToken.mockClear();
    const request = {
      type: "github_app_installation",
      org: "acme",
      repositories: ["web"],
    };

    await sandboxToken("acme/web");
    await installationToken("acme/web");

    expect(getToken.mock.calls.map(([, p]) => p.authorizationDetails)).toEqual([
      [{ ...request, permissions: ["contents:read"] }],
      [request],
    ]);
  });

  it("refuses a REST path that names no repository", async () => {
    const calls = authorizations();

    await expect(githubRead("/installation/repositories")).rejects.toThrow(
      "names no repository",
    );
    expect(calls).toEqual([]);
  });

  it("gives the channel only its target repository's sandbox token", async () => {
    const token = githubCredentials.installationToken as () => Promise<string>;

    await expect(withGitHubTarget("acme/web", token)).resolves.toBe(
      "token:acme/web=contents:read",
    );
    expect(() => token()).toThrow("names no repository");
  });

  const repository = {
    id: 3,
    name: "web",
    full_name: "acme/web",
    owner: { login: "acme" },
  };

  it("answers a webhook delivery with the token of the webhook's repository", async () => {
    const calls = authorizations();
    const route = channel.routes[0] as unknown as {
      handler: (request: Request, args: unknown) => Promise<Response>;
    };
    const pending: Promise<unknown>[] = [];

    // A dismissal without a reason, which Eve's thread reply answers.
    const response = await route.handler(
      new Request("https://agent.test/eve/v1/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request_review_comment",
          "x-github-delivery": "d1",
        },
        body: JSON.stringify({
          action: "created",
          repository,
          installation: { id: 2 },
          sender: { login: "robin", id: 5, type: "User" },
          pull_request: { number: 7 },
          comment: {
            id: 11,
            in_reply_to_id: 9,
            body: "@review-agent dismiss",
            user: { login: "robin", id: 5, type: "User" },
          },
        }),
      }),
      { from: vi.fn(), waitUntil: (p: Promise<unknown>) => pending.push(p) },
    );
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/7/comments/9/replies",
        auth: "Bearer token:acme/web",
      },
    ]);
  });

  it("ends a closed PR's sessions with the delivery's session operations", async () => {
    const calls: { url: string; auth: string | null }[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "t9",
                    isResolved: false,
                    resolvedBy: null,
                    first: {
                      nodes: [
                        {
                          databaseId: 9,
                          author: null,
                          body: "",
                          createdAt: "t",
                        },
                      ],
                    },
                    newest: { nodes: [] },
                  },
                ],
              },
            },
          },
        },
      });
    });
    const ended: string[] = [];
    const from = (address: string) => ({
      end: async () => {
        ended.push(address);
        return { deliveryId: "d", sessionId: `s-${address}` };
      },
    });
    const route = channel.routes[0] as unknown as {
      handler: (request: Request, args: unknown) => Promise<Response>;
    };
    const pending: Promise<unknown>[] = [];

    const response = await route.handler(
      new Request("https://agent.test/eve/v1/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "d2",
        },
        body: JSON.stringify({
          action: "closed",
          number: 7,
          repository,
          installation: { id: 2 },
          sender: { login: "robin", id: 5, type: "User" },
          pull_request: {
            number: 7,
            merged: true,
            head: { sha: "a".repeat(40), ref: "feature" },
            base: { sha: "b".repeat(40), ref: "main" },
          },
        }),
      }),
      { from, waitUntil: (p: Promise<unknown>) => pending.push(p) },
    );
    await Promise.all(pending);

    expect(response.status).toBe(200);
    expect(calls).toEqual([
      { url: "https://api.github.com/graphql", auth: "Bearer token:acme/web" },
    ]);
    expect(ended).toEqual(["repo:3:pull:7", "repo:3:pull:7:review-comment:9"]);
  });

  it("answers a session event with the token of the session's repository", async () => {
    const calls = authorizations();
    const { adapter } = channel as unknown as {
      adapter: Record<string, (...args: unknown[]) => unknown>;
    };
    const state = {
      conversationKind: "review_thread",
      owner: "acme",
      repo: "web",
      repositoryId: 3,
      installationId: 2,
      issueNumber: null,
      pullRequestNumber: 7,
      reviewCommentId: 11,
      reviewThreadRootCommentId: 9,
      triggeringCommentId: null,
      triggeringUserLogin: "robin",
      baseRef: null,
      baseSha: null,
      checkoutPath: null,
      defaultBranch: null,
      headRef: null,
      headSha: null,
    } as unknown as GitHubChannelState;

    const eve = newSession();
    await contextStorage.run(eve, () =>
      adapter["session.ended"](
        { type: "session.ended", data: { outcome: "failed" } },
        adapter.createAdapterContext({ state, ctx: eve, session: {} }),
      ),
    );

    expect(calls).toEqual([
      {
        url: "https://api.github.com/repos/acme/web/pulls/7/comments/9/replies",
        auth: "Bearer token:acme/web",
      },
    ]);
  });

  // Eve's own turn.started handler, with its reaction and its checkout, on a
  // fake sandbox whose firewall keeps the last policy.
  describe("at the start of a turn", () => {
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const review = {
      conversationKind: "pull_request",
      issueNumber: 7,
      triggeringCommentId: 12,
    };
    const reply = {
      conversationKind: "review_thread",
      reviewCommentId: 11,
      reviewThreadRootCommentId: 9,
    };
    const shas = { headSha: head, headRef: "feature", baseSha: base };
    const refs = { baseRef: "main", defaultBranch: "main" };

    async function start(
      state: object,
      { found = "", clearFailures = 0, checkoutExit = 0 } = {},
    ) {
      const calls: (string | null)[][] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const path = url.replace("https://api.github.com/repos/acme/web", "");
        calls.push([path, new Headers(init?.headers).get("authorization")]);
        return Response.json({
          number: 7,
          head: { ref: "feature", sha: head },
          base: { ref: "main", sha: base, repo: { default_branch: "main" } },
        });
      });
      // The hosts and the token of each policy, or the policy's name.
      const firewall: unknown[] = [];
      let failures = clearFailures;
      const sandbox = {
        resolvePath: (path: string) => path,
        run: async ({ command }: { command: string }) => ({
          exitCode: command.includes("git checkout") ? checkoutExit : 0,
          stdout: command.endsWith("2>/dev/null") ? found : head,
          stderr: "",
        }),
        setNetworkPolicy: async (
          policy:
            | string
            | { allow: Record<string, { transform: { headers: object }[] }[]> },
        ) => {
          if (typeof policy === "string") {
            if (failures-- > 0) throw new Error("vercel");
            firewall.push(policy);
            return;
          }
          firewall.push(
            Object.fromEntries(
              Object.entries(policy.allow).map(([host, rules]) => [
                host,
                rules.flatMap((rule) =>
                  rule.transform.flatMap((t) =>
                    Object.values(t.headers).map((value) =>
                      atob(String(value).replace("Basic ", "")),
                    ),
                  ),
                ),
              ]),
            ),
          );
        },
      };
      const eve = newSession();
      eve.setVirtualContext(SandboxKey, {
        environment,
        get: async () => sandbox,
      } as never);
      const { adapter } = channel as unknown as {
        adapter: Record<string, (...args: unknown[]) => unknown>;
      };
      const session = {
        owner: "acme",
        repo: "web",
        repositoryId: 3,
        installationId: 2,
        pullRequestNumber: 7,
        ...state,
      } as unknown as GitHubChannelState;
      await contextStorage.run(eve, () =>
        adapter["turn.started"](
          {
            type: "turn.started",
            data: { turnId: "t1", cause: { deliveryId: "d" }, follows: null },
          },
          adapter.createAdapterContext({
            state: session,
            ctx: eve,
            session: {},
          }),
        ),
      );
      return { calls, firewall, session };
    }

    const readOnly = ["x-access-token:token:acme/web=contents:read"];
    const checkout = {
      "*": [],
      "github.com": readOnly,
      "codeload.github.com": readOnly,
    };

    // A timeline comment names no head, so Eve's checkout also reads the PR,
    // which a token that can only read contents cannot do.
    it.each([
      [
        "a review that a comment starts",
        review,
        ["/issues/comments/12/reactions", "/pulls/7"],
      ],
      [
        "a thread reply",
        { ...reply, ...shas, ...refs },
        ["/pulls/comments/11/reactions"],
      ],
    ])(
      "checks out %s with a token that can only read, and clears it before the first model step",
      async (_kind, state, paths) => {
        const { calls, firewall, session } = await start(state);

        expect(firewall).toEqual([checkout, "allow-all"]);
        expect(session).toMatchObject({
          checkoutPath: ".",
          headSha: head,
        });
        expect(calls).toEqual(
          paths.map((path) => [path, "Bearer token:acme/web"]),
        );
      },
    );

    it("sends Eve's API calls with the server's token when the sandbox's token cannot be had", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const server = getToken.getMockImplementation();
      getToken.mockImplementation(async (connector, params) => {
        if (params.authorizationDetails[0].permissions) throw new Error("503");
        return server?.(connector, params) ?? "";
      });

      const { calls, firewall } = await start(review).finally(() =>
        getToken.mockImplementation(server as NonNullable<typeof server>),
      );

      expect(calls).toEqual([
        ["/issues/comments/12/reactions", "Bearer token:acme/web"],
        ["/pulls/7", "Bearer token:acme/web"],
      ]);
      const none = ["x-access-token:unavailable"];
      expect(firewall).toEqual([
        { "*": [], "github.com": none, "codeload.github.com": none },
        "allow-all",
      ]);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: "github.sandbox_token_failed",
        repository: "acme/web",
      });
      warn.mockRestore();
    });

    // The firewall keeps its policy after a stop and a resume.
    it("clears the firewall when Eve finds the head and skips its checkout", async () => {
      const { firewall } = await start(
        { ...reply, ...shas, ...refs },
        { found: head },
      );

      expect(firewall).toEqual(["allow-all"]);
    });

    // A post-checkout hook that exits 1 fails `git checkout`, so PR code can
    // make Eve's checkout fail after it sets the token.
    it("clears the firewall when Eve's checkout fails", async () => {
      const { firewall, session } = await start(
        { ...reply, ...shas, ...refs },
        { checkoutExit: 1 },
      );

      expect(session.checkoutPath).toBeUndefined();
      expect(firewall).toEqual([checkout, "allow-all"]);
    });

    it("tries the clear again, and logs a second failure", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const state = { ...reply, ...shas, ...refs };

      const once = await start(state, { clearFailures: 1 });
      expect(once.firewall).toEqual([checkout, "allow-all"]);
      expect(warn).not.toHaveBeenCalled();

      const twice = await start(state, { clearFailures: 2 });
      expect(twice.firewall).toEqual([checkout]);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: "github.firewall_uncleared",
        repository: "acme/web",
        pullRequest: 7,
      });
      warn.mockRestore();
    });
  });
});

describe("namesAgent", () => {
  it("starts a turn only for a comment that names the agent", () => {
    expect(namesAgent("Fixed in abc1234.")).toBe(false);
    expect(namesAgent("review-agent, please look")).toBe(false);
    expect(namesAgent("@review-agent Approve")).toBe(true);
    expect(namesAgent("Thanks @Review-Agent.")).toBe(true);
    expect(namesAgent("@review-agent\nreview again")).toBe(true);
    expect(namesAgent("@review-agents")).toBe(false);
    expect(namesAgent("@review-agent-bot")).toBe(false);
    expect(namesAgent("@review-agentſ please review")).toBe(false);
  });
});

describe("dismissal", () => {
  it("reads the reason of a reply that starts with the dismiss command", () => {
    expect(dismissal("@review-agent dismiss: the stand-in is intended.")).toBe(
      "the stand-in is intended.",
    );
    expect(
      dismissal("  @Review-Agent Dismiss — covered by ENG-1716\nsee docs"),
    ).toBe("covered by ENG-1716\nsee docs");
    expect(dismissal("@review-agent dismiss")).toBe("");
  });

  it("leaves any other reply to the thread turn", () => {
    expect(dismissal("@review-agent is this still open?")).toBeNull();
    expect(
      dismissal("@review-agent dismissing this would be wrong"),
    ).toBeNull();
    expect(
      dismissal("> @review-agent dismiss: quoted\nNo, it holds."),
    ).toBeNull();
    expect(dismissal("Please @review-agent dismiss: late mention")).toBeNull();
    expect(dismissal("@review-agents dismiss: another bot")).toBeNull();
  });
});

// GitHub's answer for a person's role on a repository.
const PERMISSION_URL =
  "https://api.github.com/repos/acme/shop/collaborators/robin/permission";
const role = (permission: string) => Response.json({ permission });

describe("repoPermission", () => {
  it("reads the person's role with the repository's token", async () => {
    const calls: [string, string | null][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push([url, new Headers(init?.headers).get("authorization")]);
      return role("write");
    });
    expect(await repoPermission("acme/shop", "robin")).toBe("write");
    expect(calls).toEqual([[PERMISSION_URL, "Bearer token:acme/shop"]]);
  });

  // A 404 can mean that the token cannot reach the repository, so it is a
  // failed read, which the admin reports, not a person without a role.
  it.each([404, 502])("throws on a %i", async (status) => {
    vi.stubGlobal("fetch", async () => new Response("", { status }));
    await expect(repoPermission("acme/shop", "robin")).rejects.toThrow(
      `returned ${status}`,
    );
  });
});

describe("dismissInThread", () => {
  it("dismisses the thread's finding and resolves the agent's thread", async () => {
    const resolved: string[] = [];
    let failNextResolve = false;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === PERMISSION_URL) return role("write");
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes("resolveReviewThread")) {
        if (failNextResolve) {
          failNextResolve = false;
          return new Response("Server error", { status: 502 });
        }
        resolved.push(variables.id);
        return Response.json({
          data: { resolveReviewThread: { thread: { isResolved: true } } },
        });
      }
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "T500",
                    isResolved: false,
                    first: {
                      nodes: [
                        {
                          databaseId: 500,
                          author: {
                            login: "review-agent",
                            __typename: "Bot",
                          },
                          body: "A finding.",
                          createdAt: "2026-11-05T00:00:00Z",
                        },
                      ],
                    },
                    newest: { nodes: [] },
                  },
                ],
              },
            },
          },
        },
      });
    });

    const dismiss = () =>
      dismissInThread(
        "acme/shop",
        7,
        500,
        "robin",
        "The stand-in is intended.",
        undefined,
      );

    const result = await dismiss();
    expect(dismissFindings).toHaveBeenCalledWith(
      { repo: "acme/shop", pr: 7, commentId: 500 },
      "robin",
      "The stand-in is intended.",
      undefined,
    );
    expect(resolved).toEqual(["T500"]);
    expect(result.resolved).toBe(true);
    expect(result.answer).toContain(
      "Dismissed by @robin: The stand-in is intended.",
    );

    // A failed resolve keeps the dismissal, and a repeated dismissal, which
    // finds the finding already dismissed, resolves the thread.
    resolved.length = 0;
    failNextResolve = true;
    expect((await dismiss()).resolved).toBeNull();
    vi.mocked(dismissFindings).mockResolvedValueOnce([]);
    const repeated = await dismiss();
    expect(repeated.resolved).toBe(true);
    expect(repeated.answer).toContain("already dismissed");
    expect(resolved).toEqual(["T500"]);
  });

  it("resolves nothing for a thread without a finding", async () => {
    vi.mocked(dismissFindings).mockResolvedValueOnce(null);
    const fetch = vi.fn(async (_url: string) => role("admin"));
    vi.stubGlobal("fetch", fetch);
    const result = await dismissInThread(
      "acme/shop",
      7,
      600,
      "robin",
      "Not a finding.",
      undefined,
    );
    expect(result.resolved).toBe(false);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([PERMISSION_URL]);
  });

  // A person who can comment but cannot write to the repository changes no
  // review record, as in the admin.
  it("dismisses nothing for a person without write access", async () => {
    vi.mocked(dismissFindings).mockClear();
    const dismiss = () =>
      dismissInThread(
        "acme/shop",
        7,
        500,
        "robin",
        "Looks fine to me.",
        undefined,
      );

    vi.stubGlobal("fetch", async () => role("read"));
    expect(await dismiss()).toEqual({
      answer:
        "Only a person with write access to acme/shop can dismiss a finding.",
      checks: null,
      resolved: false,
    });

    vi.stubGlobal("fetch", async () => new Response("", { status: 502 }));
    expect((await dismiss()).answer).toBe(
      "I could not read your access to this repository on GitHub. Reply again to retry.",
    );
    expect(dismissFindings).not.toHaveBeenCalled();
  });
});
