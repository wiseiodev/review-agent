import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cliServiceAccess,
  cliServiceLogin,
  cliServiceProject,
} from "../agent/lib/cli-service-auth";

const data = vi.hoisted(() => ({ projects: ["prj_builder1234567890"] }));
vi.mock("../agent/lib/db/client", () => ({
  getDb: () => ({
    select: () => ({
      from: () =>
        Object.assign(Promise.resolve([{ projects: data.projects }]), {
          where: async () => [{ projects: data.projects }],
        }),
    }),
  }),
}));
vi.mock("@vercel/oidc", () => ({
  getVercelOidcToken: async () =>
    `e30.${Buffer.from(JSON.stringify({ owner: "acme", owner_id: "team_acme", project: "review-agent" })).toString("base64url")}.`,
}));
const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
});
const issuer = "https://oidc.vercel.com/acme";
const claims = {
  iss: issuer,
  aud: "https://vercel.com/acme",
  sub: "owner:acme:project:builder:environment:production",
  owner_id: "team_acme",
  project_id: "prj_builder1234567890",
  environment: "production",
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 300,
};
function token(patch: Record<string, unknown> = {}) {
  const input = [
    { alg: "ES256", kid: "test-air-service" },
    { ...claims, ...patch },
  ]
    .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
    .join(".");
  return `${input}.${sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
beforeEach(() => {
  data.projects = ["prj_builder1234567890"];
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const url = String(input);
    if (
      [issuer, "https://oidc.vercel.com"].some(
        (value) => url === `${value}/.well-known/openid-configuration`,
      )
    )
      return Response.json({
        issuer: url.replace("/.well-known/openid-configuration", ""),
        jwks_uri: `${issuer}/.well-known/jwks`,
      });
    if (url === `${issuer}/.well-known/jwks`)
      return Response.json({
        keys: [
          {
            ...publicKey.export({ format: "jwk" }),
            kid: "test-air-service",
            alg: "ES256",
            use: "sig",
          },
        ],
      });
    throw new Error("Unexpected authentication destination");
  });
});
afterEach(() => vi.unstubAllGlobals());
it("verifies the service signature and stable project identity without a human credential", async () => {
  expect(await cliServiceLogin(token())).toBe(
    "vercel:prj_builder1234567890:production",
  );
  expect(cliServiceProject("vercel:prj_builder1234567890:production")).toBe(
    "prj_builder1234567890",
  );
  expect(cliServiceProject("some-human")).toBeNull();
  expect(await cliServiceLogin(token({ iss: "https://oidc.vercel.com" }))).toBe(
    "vercel:prj_builder1234567890:production",
  );
  expect(await cliServiceAccess("example/repo", "prj_builder1234567890")).toBe(
    true,
  );
  data.projects = [];
  expect(await cliServiceLogin(token())).toBeNull();
  expect(await cliServiceAccess("example/repo", "prj_builder1234567890")).toBe(
    false,
  );
});
it("rejects other projects, environments, teams, audiences, expiry, and forged signatures", async () => {
  for (const patch of [
    { project_id: "prj_other1234567890" },
    { environment: "preview" },
    { environment: "development" },
    { owner_id: "another-team" },
    { aud: "https://other.example" },
    { exp: 1 },
    { iss: "https://other.example" },
    { external_sub: "a-person" },
    { user_id: "a-person" },
  ])
    expect(await cliServiceLogin(token(patch))).toBeNull();
  const forged = token().split(".");
  forged[2] = Buffer.alloc(64).toString("base64url");
  expect(await cliServiceLogin(forged.join("."))).toBeNull();
});
