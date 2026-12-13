import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  concludeInOrder,
  inOrder,
  resultsOfHead,
} from "../agent/lib/db/reviews";

const getDb = vi.hoisted(() => vi.fn());
vi.mock("../agent/lib/db/client", () => ({ getDb }));

const repo = "acme/web";
const pr = 7;

// Each lock as `connection:key`, in the order that the code took them, and
// `connection:limit` for a limit of the wait for the next one. A connection
// whose `down` is set refuses each lock.
let locks: string[] = [];
let connections = 0;
let down = false;

const connection = () => {
  const name = ++connections;
  const tx = {
    execute: async (query: SQL) => {
      if (down) throw new Error("offline");
      const { params } = new PgDialect().sqlToQuery(query);
      locks.push(`${name}:${params[0] ?? "limit"}`);
    },
    // A nested transaction is a savepoint on the same connection.
    transaction: async (run: (tx: unknown) => unknown) => run(tx),
  };
  return tx;
};

beforeEach(() => {
  locks = [];
  connections = 0;
  down = false;
  // The pool gives each transaction of `getDb()` its own connection.
  getDb.mockReturnValue({
    transaction: async (run: (tx: unknown) => unknown) => run(connection()),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("takes the result lock second, on the connection that holds the send lock", async () => {
  await inOrder(repo, pr, (db) =>
    concludeInOrder(repo, pr, async () => undefined, db),
  );
  expect(locks).toEqual([`1:${repo}:send`, "1:limit", `1:${repo}`]);
});

it("concludes without the lock when the database cannot give it, with or without the send lock", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const conclude = vi.fn(async () => "neutral");

  down = true;
  expect(await concludeInOrder(repo, pr, conclude)).toBe("neutral");
  expect(conclude).toHaveBeenCalledTimes(1);

  down = false;
  const both = await inOrder(repo, pr, (db) => {
    down = true;
    return concludeInOrder(repo, pr, conclude, db);
  });
  expect(both).toBe("neutral");
  expect(conclude).toHaveBeenCalledTimes(2);
});

// A later result replaces the earlier ones of its own PR only, and a review
// without a result or a check run replaces none.
it("reads the latest result of each PR that has the head", async () => {
  const query = vi.fn(async (_query: unknown, _params: unknown[]) => ({
    rows: [["review-1"], ["review-2"]],
  }));
  const db = drizzle({ client: { query } as never });

  expect(await resultsOfHead(repo, "head", db as never)).toEqual([
    "review-1",
    "review-2",
  ]);
  const [[text, params]] = query.mock.calls;
  expect((text as { text: string }).text).toBe(
    'select distinct on ("reviews"."pr") "id" from "reviews" where ("reviews"."repo" = $1 and "reviews"."head_sha" = $2 and "reviews"."score" is not null and "reviews"."check_run_id" is not null) order by "reviews"."pr", "reviews"."started_at" desc',
  );
  expect(params).toEqual([repo, "head"]);
});

it("does not conclude twice when the write fails under the lock", async () => {
  const conclude = vi.fn(async () => {
    throw new Error("GitHub is down");
  });
  await expect(concludeInOrder(repo, pr, conclude)).rejects.toThrow(
    "GitHub is down",
  );
  expect(conclude).toHaveBeenCalledTimes(1);
});
