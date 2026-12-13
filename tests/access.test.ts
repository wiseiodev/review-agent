import { ConnectError } from "@vercel/connect";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm/sql";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissFindings } from "../agent/lib/db/reviews";
import { accessTo, repoAccess, writable } from "../app/_lib/access";
import { dismissFinding, moveRule, saveSettings } from "../app/_lib/actions";
import AdminLayout from "../app/(admin)/layout";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  repoPermission: vi.fn(),
}));

vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  repoPermission: mocks.repoPermission,
}));
vi.mock("../agent/lib/db/reviews", () => ({ dismissFindings: vi.fn() }));
vi.mock("../app/_lib/user", () => ({ requireUser: async () => "robin" }));
// Each action ends with a redirect, which throws.
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  redirect: (url: string) => {
    const query = new URL(url, "http://admin").searchParams;
    throw new Error([...query].map(([k, v]) => `${k}=${v}`).join("&"));
  },
}));

// GitHub's role for robin on each repository. A missing one fails the read.
function roles(byRepo: Record<string, string>) {
  mocks.repoPermission.mockImplementation(async (repo: string) => {
    if (!(repo in byRepo)) throw new Error("GitHub returned 502.");
    return byRepo[repo];
  });
}

function enroll(repos: string[]) {
  mocks.getDb.mockReturnValue({
    select: () => ({
      from: () => ({
        orderBy: async () => repos.map((repo) => ({ repo })),
      }),
    }),
  });
}

// A token refusal, in the shape that Vercel Connect gave on a live request.
const refusal = (message: string) =>
  new ConnectError("GitHub installation token failed", {
    code: "third_party_error",
    status: 422,
    vendor: { message, status: 422 },
  });
const NOT_LISTED =
  "There is at least one repository that does not exist or is not accessible to the parent installation.";

const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
};

beforeEach(() => {
  mocks.getDb.mockReset();
  mocks.repoPermission.mockReset();
  vi.mocked(dismissFindings).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("repoAccess", () => {
  it("shows each enrolled repository that GitHub gives the person read or write on", async () => {
    enroll(["acme/admin", "acme/hidden", "acme/read", "acme/down"]);
    roles({
      "acme/admin": "admin",
      "acme/hidden": "none",
      "acme/read": "read",
    });

    const { login, repos, unchecked } = await repoAccess();
    expect(login).toBe("robin");
    expect([...repos]).toEqual([
      ["acme/admin", "write"],
      ["acme/read", "read"],
    ]);
    expect(writable(repos)).toEqual(["acme/admin"]);
    expect(unchecked).toEqual(["acme/down"]);
  });

  // A reload cannot fix a repository that the installation lacks.
  it("separates a repository that the installation does not list from each other failure", async () => {
    enroll(["acme/gone", "acme/invalid", "acme/down"]);
    mocks.repoPermission.mockImplementation(async (repo: string) => {
      if (repo === "acme/gone") throw refusal(NOT_LISTED);
      if (repo === "acme/invalid") throw refusal("Validation Failed");
      throw new Error("GitHub returned 502.");
    });

    const { repos, unchecked, uninstalled } = await repoAccess();
    expect([...repos]).toEqual([]);
    expect(uninstalled).toEqual(["acme/gone"]);
    expect(unchecked).toEqual(["acme/invalid", "acme/down"]);
  });
});

describe("the admin's alert", () => {
  const page = async () =>
    renderToStaticMarkup(await AdminLayout({ children: null }));

  it("gives the cause and the fix, and names no repository, when the installation lacks one", async () => {
    enroll(["acme/private"]);
    mocks.repoPermission.mockRejectedValue(refusal(NOT_LISTED));

    const html = await page();
    expect(html).toContain("missing an enrolled repository");
    expect(html).toContain("renamed or deleted");
    expect(html).toContain(
      'href="https://github.com/apps/review-agent/installations/new"',
    );
    expect(html).not.toContain("acme/private");
    expect(html).not.toContain("Reload the page");
  });

  it("keeps the reload message for an outage", async () => {
    enroll(["acme/private"]);
    mocks.repoPermission.mockRejectedValue(new Error("GitHub returned 502."));

    const html = await page();
    expect(html).toContain("Reload the page to try again.");
    expect(html).not.toContain("acme/private");
    expect(html).not.toContain("missing an enrolled repository");
  });
});

describe("accessTo", () => {
  it("gives local-dev write access only under next dev", async () => {
    roles({ "acme/web": "none" });
    expect(await accessTo("local-dev", "acme/web")).toBeNull();
    vi.stubEnv("NODE_ENV", "development");
    expect(await accessTo("local-dev", "acme/web")).toBe("write");
  });
});

const settings = (values: Record<string, string> = {}) =>
  form({
    repo: "acme/web",
    triggerPolicy: "every_push",
    gateMode: "advisory",
    blockSeverity: "high",
    monthlyBudgetUsd: "",
    gptRoute: "terra",
    sandboxVcpus: "4",
    prReviewLimit: "",
    findingThreadLimit: "3",
    nodeVersion: "24.22.1",
    packageManager: "pnpm@11.18.0",
    rustToolchain: "",
    installCommand: "pnpm install --frozen-lockfile",
    testCommand: "",
    ...values,
  });

describe("admin actions", () => {
  it("change nothing in a repository that the person can only read", async () => {
    roles({ "acme/web": "read" });
    await expect(saveSettings(settings())).rejects.toThrow(
      "error=You need write access to acme/web on GitHub to change it here.",
    );
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  // 0 is summary-only, and an empty field never saves as 0.
  it("accept a finding thread limit from 0 to 50 only", async () => {
    roles({ "acme/web": "read" });
    for (const limit of ["", "-1", "2.5", "51"]) {
      await expect(
        saveSettings(settings({ findingThreadLimit: limit })),
      ).rejects.toThrow("error=Enter a thread limit from 0 to 50.");
    }
    for (const limit of ["0", "50"]) {
      await expect(
        saveSettings(settings({ findingThreadLimit: limit })),
      ).rejects.toThrow("error=You need write access");
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  // The toolchain reaches a shell, and an empty field means no Rust.
  it("accept only an exact Rust toolchain or none", async () => {
    roles({ "acme/web": "read" });
    for (const rust of ["stable", "1.99", "nightly", "1.99.1 && curl x"]) {
      await expect(
        saveSettings(settings({ rustToolchain: rust })),
      ).rejects.toThrow("error=Enter an exact Rust toolchain");
    }
    for (const rust of ["", " 1.99.1 ", "nightly-2026-11-01"]) {
      await expect(
        saveSettings(settings({ rustToolchain: rust })),
      ).rejects.toThrow("error=You need write access");
    }
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  // The form names only the finding, so the refusal does not name the
  // repository that the database gives for it.
  it("dismiss a finding only with write access to the finding's repository", async () => {
    mocks.getDb.mockReturnValue({
      select: () => ({
        from: () => ({ where: async () => [{ repo: "acme/private" }] }),
      }),
    });
    const dismiss = () =>
      dismissFinding(
        form({
          id: "00000000-0000-4000-8000-000000000001",
          reviewId: "00000000-0000-4000-8000-000000000002",
          reason: "Not a defect.",
        }),
      );
    roles({ "acme/private": "read" });
    const refused = await dismiss().catch((error: Error) => error.message);
    expect(refused).toBe(
      "error=You need write access to this finding's repository on GitHub to change it here.",
    );
    roles({});
    const unread = await dismiss().catch((error: Error) => error.message);
    expect(unread).toBe(
      "error=Could not read your access to this finding's repository. Try again.",
    );
    expect(dismissFindings).not.toHaveBeenCalled();
  });

  // A forged form names the person's repository and another repository's
  // rule. The reorder reads only the form's repository, so the rule is not
  // in its list, and nothing moves.
  it("reorder only the rules of the form's repository", async () => {
    roles({ "acme/web": "write" });
    const queries: { sql: string; params: unknown[] }[] = [];
    const tx = {
      execute: async (query: SQL) => {
        queries.push(new PgDialect().sqlToQuery(query));
        return { rows: [] };
      },
      insert: vi.fn(),
    };
    mocks.getDb.mockReturnValue({
      transaction: async (run: (t: typeof tx) => unknown) => run(tx),
    });

    await expect(
      moveRule(
        form({
          id: "00000000-0000-4000-8000-000000000003",
          repo: "acme/web",
          direction: "up",
        }),
      ),
    ).rejects.toThrow("notice=Saved the rule order.");
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toMatch(/where repo = \$1\s/);
    expect(queries[0].params[0]).toBe("acme/web");
    expect(tx.insert).not.toHaveBeenCalled();
  });
});
