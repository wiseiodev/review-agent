import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, expect, it, vi } from "vitest";
import channel from "../agent/channels/cli";
import { cliReviews } from "../agent/lib/db/schema";

const base = "b".repeat(40);
const snapshot = {
  repo: "acme/review-agent",
  branch: "feature",
  baseSha: base,
  headSha: "a".repeat(40),
  treeSha: "c".repeat(40),
  mode: "working",
  instructions: "",
  files: [{ path: "src/a.ts", mode: "100644", content: "YQ==" }],
};
const requestId = "c597de6c-949b-4367-841a-e98db01fcfef";
const prior = (id: string, values: Record<string, unknown> = {}) => ({
  id,
  actor: "writer",
  repo: snapshot.repo,
  branch: snapshot.branch,
  baseSha: base,
  mode: "working",
  status: "completed",
  result: { score: 3 },
  ...values,
});
const newest = "11111111-1111-4111-8111-111111111111";
const older = "22222222-2222-4222-8222-222222222222";

const data = vi.hoisted(() => ({
  byId: {} as Record<string, unknown>,
  recent: [] as unknown[],
  where: null as unknown,
  inserted: null as Record<string, unknown> | null,
}));
vi.mock("../agent/lib/cli-auth", () => ({
  beginCliLogin: vi.fn(),
  completeCliLogin: vi.fn(),
  revokeCliToken: vi.fn(),
  cliLogin: async () => "writer",
  cliAccess: async () => true,
}));
vi.mock("../agent/lib/cli-configuration", () => ({
  cliConfiguration: async () => ({}),
  configurationHash: () => "hash",
}));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  readGate: async () => ({ skip: null }),
}));
vi.mock("../agent/lib/cli-reviews", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-reviews")>()),
  cliReview: async (id: string) => data.byId[id] ?? null,
  cliReviewLinks: async () => [],
}));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: (table: unknown) => ({
        where: (condition: unknown) => {
          if (table !== cliReviews)
            return Promise.resolve([{ repo: snapshot.repo }]);
          data.where = condition;
          return {
            orderBy: () => ({
              limit: async (count: number) => data.recent.slice(0, count),
            }),
          };
        },
      }),
    }),
    insert: () => ({
      values: (value: Record<string, unknown>) => {
        data.inserted = value;
        return {
          onConflictDoNothing: () => ({
            returning: async () => [{ id: value.id }],
          }),
        };
      },
    }),
  }),
}));
beforeEach(() => {
  data.byId = {};
  data.recent = [];
  data.inserted = null;
});

async function request(extra: Record<string, unknown> = {}) {
  const route = channel.routes.find(
    (route) =>
      route.transport === "http" &&
      route.method === "POST" &&
      route.path === "/eve/v1/air/reviews",
  );
  if (route?.transport !== "http") throw Error("No review route");
  const from = () => ({ send: async () => ({}) });
  const response = (await route.handler(
    new Request("https://reviews.example.com/eve/v1/air/reviews", {
      method: "POST",
      body: JSON.stringify({
        id: requestId,
        snapshot: { ...snapshot, ...extra },
      }),
    }),
    { from } as never,
  )) as Response;
  return { status: response.status, body: await response.json() };
}

it("continues from the actor's newest eligible review of the branch when the request names none", async () => {
  data.recent = [prior(newest), prior(older)];
  expect(await request()).toEqual({
    status: 202,
    body: { id: requestId, status: "queued", predecessorId: newest },
  });
  expect(data.inserted).toMatchObject({ predecessorId: newest });
  // The query holds each condition, so no number of newer reviews in another
  // mode, on another base, or without a result can hide the eligible one.
  const { sql, params } = new PgDialect().sqlToQuery(data.where as SQL);
  expect(sql).toBe(
    '("cli_reviews"."repo" = $1 and "cli_reviews"."branch" = $2 and "cli_reviews"."actor" = $3 and "cli_reviews"."base_sha" = $4 and "cli_reviews"."mode" = $5 and "cli_reviews"."status" = $6 and "cli_reviews"."result" is not null)',
  );
  expect(params).toEqual([
    snapshot.repo,
    snapshot.branch,
    "writer",
    base,
    "working",
    "completed",
  ]);

  // The predecessor rule still decides the row that the query gives.
  data.recent = [prior(newest, { status: "failed" })];
  expect((await request()).body).toEqual({ id: requestId, status: "queued" });
});

it("starts a full review when the branch has no eligible review or the request asks for one", async () => {
  expect(await request()).toEqual({
    status: 202,
    body: { id: requestId, status: "queued" },
  });
  expect(data.inserted?.predecessorId).toBeUndefined();
  data.recent = [prior(newest)];
  expect((await request({ fresh: true })).body).toEqual({
    id: requestId,
    status: "queued",
  });
  expect(data.inserted?.predecessorId).toBeUndefined();
});

it("keeps the predecessor that the request names", async () => {
  data.recent = [prior(newest)];
  data.byId[older] = prior(older);
  expect((await request({ predecessorId: older })).body).toMatchObject({
    predecessorId: older,
  });
  expect(data.inserted).toMatchObject({ predecessorId: older });
});

it("refuses a request for a fresh review that also names a predecessor", async () => {
  data.byId[older] = prior(older);
  expect((await request({ fresh: true, predecessorId: older })).status).toBe(
    400,
  );
  expect(data.inserted).toBeNull();
});

it("answers a resumed request with the predecessor that its first send got", async () => {
  data.byId[requestId] = {
    ...prior(requestId, { status: "running", result: null }),
    treeSha: snapshot.treeSha,
    instructions: "",
    predecessorId: newest,
  };
  expect(await request()).toEqual({
    status: 200,
    body: { id: requestId, status: "running", predecessorId: newest },
  });
  expect((await request({ predecessorId: older })).status).toBe(409);
  // The first send was not fresh, so a fresh send is another request.
  expect((await request({ fresh: true })).status).toBe(409);
  expect(data.inserted).toBeNull();
});

// A resume of an accepted request sends nothing, so the CLI reads the choice
// from the review's status.
it("returns the stored predecessor with the review's status", async () => {
  const route = channel.routes.find(
    (route) =>
      route.transport === "http" &&
      route.method === "GET" &&
      route.path === "/eve/v1/air/reviews/:id",
  );
  if (route?.transport !== "http") throw Error("No status route");
  const status = async () =>
    (
      (await route.handler(
        new Request(
          `https://reviews.example.com/eve/v1/air/reviews/${requestId}`,
        ),
        { params: { id: requestId }, from: () => ({}) } as never,
      )) as Response
    ).json();
  const stored = {
    startedAt: new Date(),
    generatedFiles: [],
    baseGeneratedFiles: null,
    model: null,
  };

  data.byId[requestId] = prior(requestId, { ...stored, predecessorId: newest });
  expect(await status()).toMatchObject({
    id: requestId,
    status: "completed",
    predecessorId: newest,
  });
  data.byId[requestId] = prior(requestId, { ...stored, predecessorId: null });
  expect(await status()).not.toHaveProperty("predecessorId");
  expect(await status()).not.toHaveProperty("baseGeneratedFiles");

  const baseGeneratedFiles = ["db/0.snap"];
  data.byId[requestId] = prior(requestId, { ...stored, baseGeneratedFiles });
  expect(await status()).toMatchObject({ baseGeneratedFiles });
});

// The upload of a stacked branch leaves out the content of a generated file
// that only its unpublished base changed.
it("records the generated files that the uploaded base left out, apart from the changed files", async () => {
  const left = (path: string) => ({
    path,
    mode: "100644",
    hash: "e".repeat(40),
  });
  await request({
    generated: [left("db/1.snap")],
    baseSnapshot: {
      anchorSha: "d".repeat(40),
      treeSha: "f".repeat(40),
      commit: "YQ==",
      files: [],
      generated: [left("db/0.snap")],
    },
  });
  expect(data.inserted).toMatchObject({
    generatedFiles: ["db/1.snap"],
    baseGeneratedFiles: ["db/0.snap"],
  });

  await request();
  expect(data.inserted).toMatchObject({
    generatedFiles: [],
    baseGeneratedFiles: [],
  });
});
