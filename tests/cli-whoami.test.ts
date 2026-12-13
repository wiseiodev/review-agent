import { expect, it, vi } from "vitest";
import channel from "../agent/channels/cli";
import cliPackage from "../cli/package.json";

const data = vi.hoisted(() => ({
  repo: "Example/Repo" as string | null,
  access: true,
  login: "vercel:prj_builder1234567890:production" as string | null,
  gate: vi.fn(),
}));
vi.mock("../agent/lib/cli-auth", () => ({
  beginCliLogin: vi.fn(),
  completeCliLogin: vi.fn(),
  revokeCliToken: vi.fn(),
  cliLogin: async () => data.login,
  cliAccess: async () => data.access,
}));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () => ({
        where: async () => (data.repo ? [{ repo: data.repo }] : []),
      }),
    }),
  }),
}));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  readGate: data.gate,
}));
it("reads the enrolled spelling for repository policy and preserves access denial", async () => {
  const route = channel.routes.find(
    (route) =>
      route.transport === "http" &&
      route.method === "GET" &&
      route.path === "/eve/v1/air/whoami",
  );
  if (route?.transport !== "http") throw Error("No identity route");
  data.gate.mockResolvedValue({ skip: null });
  const request = new Request(
    "https://reviews.example.com/eve/v1/air/whoami?repo=example/repo",
  );
  const response = (await route.handler(request, {} as never)) as Response;
  expect(await response.json()).toMatchObject({
    repo: "Example/Repo",
    canReview: true,
    blocked: null,
  });
  expect(data.gate).toHaveBeenCalledWith("Example/Repo");
  data.access = false;
  data.gate.mockClear();
  expect(((await route.handler(request, {} as never)) as Response).status).toBe(
    403,
  );
  expect(data.gate).not.toHaveBeenCalled();
});

it("answers 401 for a missing terminal sign-in and keeps 403 for a failed service token", async () => {
  data.login = null;
  const routes = channel.routes.filter(
    (route) =>
      route.transport === "http" &&
      route.path.startsWith("/eve/v1/air/") &&
      !/\/(login|logout)/.test(route.path),
  );
  expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
    "GET /eve/v1/air/whoami",
    "POST /eve/v1/air/reviews",
    "GET /eve/v1/air/reviews/:id",
    "POST /eve/v1/air/reviews/:id/cancel",
    "POST /eve/v1/air/reviews/:id/link",
  ]);
  const versions = new Set<string | null>();
  const status = async (authorization?: string) => {
    const statuses = [];
    for (const route of routes) {
      if (route.transport !== "http") throw Error("Not an HTTP route");
      const request = new Request("https://reviews.example.com/eve/v1/air/x", {
        method: route.method,
        headers: authorization ? { authorization } : {},
      });
      const context = {
        params: { id: "c597de6c-949b-4367-841a-e98db01fcfef" },
      };
      const response = (await route.handler(
        request,
        context as never,
      )) as Response;
      versions.add(response.headers.get("x-air-cli-version"));
      statuses.push(response.status);
    }
    return statuses;
  };
  expect(await status()).toEqual([401, 401, 401, 401, 401]);
  expect(await status(`Bearer ${"a".repeat(43)}`)).toEqual([
    401, 401, 401, 401, 401,
  ]);
  expect(await status("Bearer header.claims.signature")).toEqual([
    403, 403, 403, 403, 403,
  ]);
  expect([...versions]).toEqual([cliPackage.version]);
});
