import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execute = promisify(execFile);
const ownVersion: string = JSON.parse(
  readFileSync("cli/package.json", "utf8"),
).version;

it.each([
  { args: ["review", "--jsonl", "--issue"], jsonl: true },
  { args: ["review", "--jsonl", "--unknown"], jsonl: true },
  { args: ["review", "--jsonl", "--jsonl=true"], jsonl: true },
  { args: ["review", "--json", "--issue"], jsonl: false },
  { args: ["review", "--instructions", "--jsonl", "--unknown"], jsonl: false },
  { args: ["review", "--issue=--jsonl", "--unknown"], jsonl: false },
])(
  "reports argument errors without treating option values as output flags: $args",
  async ({ args, jsonl }) => {
    const result = await execute(process.execPath, [
      resolve("cli/air.mjs"),
      ...args,
    ]).catch((error) => error);
    expect(result.code).toBe(2);
    if (jsonl)
      expect(JSON.parse(result.stdout)).toMatchObject({
        type: "review.error",
        id: null,
        error: expect.any(String),
      });
    else expect(result.stdout).toBe("");
  },
);

it.each(["token", "file", "brokered"])(
  "uses %s service authentication without storing or deleting terminal credentials",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "air-service-client-"));
    const config = join(root, ".config", "review-agent");
    mkdirSync(config, { recursive: true });
    const auth = join(config, "auth.json");
    writeFileSync(auth, "human credential fixture", { mode: 0o600 });
    const bootstrap = join(root, "home.mjs");
    writeFileSync(
      bootstrap,
      `import os from 'node:os';import {syncBuiltinESMExports} from 'node:module';os.homedir=()=>${JSON.stringify(root)};syncBuiltinESMExports();`,
    );
    const tokenPath = join(root, "service-token");
    writeFileSync(tokenPath, "test-service-token", { mode: 0o600 });
    const headers: (string | undefined)[] = [];
    const server = createServer((req, res) => {
      headers.push(req.headers.authorization);
      if (mode === "file" && req.url?.includes("/reviews/")) {
        writeFileSync(tokenPath, "renewed-service-token", { mode: 0o600 });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "c597de6c-949b-4367-841a-e98db01fcfef",
            status: headers.length === 1 ? "running" : "completed",
            result: { findings: [] },
          }),
        );
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ login: "service-fixture" }));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No server");
      const env = {
        ...process.env,
        AIR_SERVER: `http://127.0.0.1:${address.port}`,
        AIR_TOKEN: mode === "token" ? "test-service-token" : "",
        AIR_TOKEN_FILE: mode === "file" ? tokenPath : "",
        AIR_AUTH: mode === "brokered" ? "brokered" : "",
      };
      const args = ["--import", bootstrap, resolve("cli/air.mjs")];
      const result = await execute(process.execPath, [...args, "whoami"], {
        env,
      });
      expect(result.stdout).toContain("service-fixture");
      expect(headers).toEqual([
        mode !== "brokered" ? "Bearer test-service-token" : undefined,
      ]);
      await expect(
        execute(process.execPath, [...args, "logout"], { env }),
      ).rejects.toThrow();
      expect(headers).toHaveLength(1);
      expect(readFileSync(auth, "utf8")).toBe("human credential fixture");
      if (mode === "file") {
        headers.length = 0;
        await execute(
          process.execPath,
          [
            ...args,
            "review",
            "--resume",
            "c597de6c-949b-4367-841a-e98db01fcfef",
            "--json",
          ],
          { env },
        );
        expect(headers).toEqual([
          "Bearer test-service-token",
          "Bearer renewed-service-token",
        ]);
        chmodSync(tokenPath, 0o644);
        await expect(
          execute(process.execPath, [...args, "whoami"], { env }),
        ).rejects.toThrow("private regular file");
        expect(headers).toHaveLength(2);
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("tells an agent that an expired sign-in needs a person", async () => {
  const server = createServer((_req, res) => {
    res.statusCode = 401;
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server");
    const result = await execute(
      process.execPath,
      [resolve("cli/air.mjs"), "whoami"],
      {
        env: {
          ...process.env,
          AIR_SERVER: `http://127.0.0.1:${address.port}`,
          AIR_TOKEN: "expired-token",
          AIR_TOKEN_FILE: "",
          AIR_AUTH: "",
        },
      },
    ).catch((error) => error);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("ask a person to run air login");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

it("tells an agent that a terminal without a sign-in needs a person", async () => {
  const home = mkdtempSync(join(tmpdir(), "air-no-login-"));
  try {
    const result = await execute(
      process.execPath,
      [resolve("cli/air.mjs"), "whoami"],
      {
        env: {
          ...process.env,
          HOME: home,
          AIR_TOKEN: "",
          AIR_TOKEN_FILE: "",
          AIR_AUTH: "",
        },
      },
    ).catch((error) => error);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("ask a person to run air login");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

it.each(["json", "jsonl"])(
  "resumes the immutable snapshot with %s output after failed admission",
  async (format) => {
    const root = mkdtempSync(join(tmpdir(), "air-client-"));
    const cwd = join(root, "repo");
    const home = join(root, "client");
    const config = join(home, ".config", "review-agent");
    mkdirSync(cwd);
    mkdirSync(config, { recursive: true });
    const cli = resolve("cli/air.mjs");
    const requests: {
      method: string;
      path: string;
      body: Record<string, unknown> | null;
    }[] = [];
    let attempts = 0;
    let admittedSnapshot: Record<string, unknown> = {};
    const intent = "Linear issue: WEB-222\n\nCheck the acceptance criteria";
    const earlier = "11111111-1111-4111-8111-111111111111";
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString())
        : null;
      requests.push({
        method: request.method ?? "",
        path: request.url ?? "",
        body,
      });
      response.setHeader("content-type", "application/json");
      response.setHeader("x-air-cli-version", "9.0.0");
      if (request.method === "POST") {
        admittedSnapshot = body.snapshot;
        attempts++;
        response.statusCode = attempts === 1 ? 503 : 202;
        // The server continues from an earlier review unless the request
        // asks for none.
        response.end(
          JSON.stringify({
            id: body.id,
            status: "queued",
            ...(!body.snapshot.fresh && { predecessorId: earlier }),
          }),
        );
      } else {
        response.end(
          JSON.stringify({
            ...admittedSnapshot,
            ...(!admittedSnapshot.fresh && { predecessorId: earlier }),
            configurationMatches: true,
            id: request.url?.split("/").at(-1),
            status: "completed",
            result: { findings: [] },
          }),
        );
      }
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("No test server");
      writeFileSync(
        join(config, "auth.json"),
        JSON.stringify({
          server: `http://127.0.0.1:${address.port}`,
          token: "test-only",
        }),
        { mode: 0o600 },
      );
      const git = (...args: string[]) =>
        execute("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd });
      await git("init", "-q", "-b", "main");
      await git("config", "user.name", "Test");
      await git("config", "user.email", "test@example.com");
      await git(
        "remote",
        "add",
        "origin",
        "git@github.com:acme/review-agent.git",
      );
      writeFileSync(join(cwd, "work.txt"), "base\n");
      await git("add", ".");
      await git("-c", "commit.gpgsign=false", "commit", "-qm", "base");
      await git("update-ref", "refs/remotes/origin/main", "HEAD");
      await git(
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      );
      writeFileSync(join(cwd, "work.txt"), "original request\n");
      const run = async (args: string[]) => {
        const bootstrap = join(root, "client-home.mjs");
        writeFileSync(
          bootstrap,
          `import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module'; os.homedir=()=>${JSON.stringify(home)}; syncBuiltinESMExports();`,
        );
        return execute(
          process.execPath,
          ["--import", bootstrap, cli, ...args],
          {
            cwd,
          },
        );
      };
      const missing = await run(["review", "status", `--${format}`]).catch(
        (error) => error,
      );
      expect(missing.code).toBe(4);
      expect(JSON.parse(missing.stdout)).toMatchObject({
        status: "missing",
        matchesCurrentSnapshot: false,
      });
      const invalid = await run([
        "review",
        `--${format}`,
        "--issue",
        "bad issue",
      ]).catch((error) => error);
      expect(invalid.code).toBe(2);
      expect(requests).toHaveLength(0);
      const authFile = join(config, "auth.json");
      const savedAuth = readFileSync(authFile, "utf8");
      rmSync(authFile);
      const unsigned = await run(["review", "--jsonl"]).catch((error) => error);
      expect(unsigned.code).toBe(2);
      expect(JSON.parse(unsigned.stdout)).toMatchObject({
        type: "review.error",
        id: null,
      });
      writeFileSync(authFile, savedAuth, { mode: 0o600 });
      const rejected = await run([
        "review",
        `--${format}`,
        "--issue",
        "eng-2035",
        "--instructions",
        intent,
      ]).catch((error) => error);
      expect(rejected).toMatchObject({ code: 2 });
      expect(rejected.stderr).toContain("AIR returned HTTP 503");
      const receipt = JSON.parse(
        readFileSync(
          join(
            config,
            `review-${createHash("sha256").update("acme/review-agent").digest("hex")}.json`,
          ),
          "utf8",
        ),
      );
      const pending = join(config, `pending-${receipt.id}.json`);
      expect(
        (requests[0].body as { snapshot: { instructions: string } }).snapshot
          .instructions,
      ).toBe(`Linear issue: ENG-2035\n\n${intent}`);
      if (format === "jsonl") {
        expect(
          rejected.stdout
            .trim()
            .split("\n")
            .map((line: string) => JSON.parse(line)),
        ).toEqual([
          expect.objectContaining({ type: "review.requested", id: receipt.id }),
          expect.objectContaining({ type: "review.error", id: receipt.id }),
        ]);
      } else expect(rejected.stdout).toBe("");
      expect(statSync(pending).mode & 0o777).toBe(0o600);
      expect(statSync(config).mode & 0o777).toBe(0o700);
      writeFileSync(join(cwd, "work.txt"), "later unrelated edit\n");
      const authPath = join(config, "auth.json");
      const originalAuth = readFileSync(authPath, "utf8");
      writeFileSync(
        authPath,
        JSON.stringify({ server: "http://127.0.0.1:1", token: "other-server" }),
      );
      await expect(
        run(["review", "--resume", receipt.id, "--json"]),
      ).rejects.toMatchObject({ code: 2 });
      expect(requests).toHaveLength(1);
      expect(existsSync(pending)).toBe(true);
      writeFileSync(authPath, originalAuth);
      const result = await run([
        "review",
        "--resume",
        receipt.id,
        `--${format}`,
      ]);
      const lines = result.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines.at(-1).status).toBe("completed");
      // A resumed request also names the review that it continues.
      expect(result.stderr).toContain(`Continuing from your review ${earlier}`);
      expect(result.stderr.split("A newer AIR CLI").length - 1).toBe(1);
      if (format === "jsonl")
        expect(lines.map((line) => line.type)).toEqual([
          "review.status",
          "review.result",
        ]);
      expect(requests.map((r) => r.method)).toEqual(["POST", "POST", "GET"]);
      expect(requests[1].body).toEqual(requests[0].body);
      expect(existsSync(pending)).toBe(false);
      // A resume of a request that AIR already accepted sends nothing, so the
      // review's status names the review that it continues.
      const accepted = await run(["review", "--resume", receipt.id, "--json"]);
      expect(accepted.stderr).toContain(`Continuing from review ${earlier}.`);
      expect(requests.map((r) => r.method)).toEqual([
        "POST",
        "POST",
        "GET",
        "GET",
      ]);
      requests.pop();
      writeFileSync(join(cwd, "work.txt"), "original request\n");
      const status = await run([
        "review",
        "status",
        "--json",
        "--instructions",
        intent,
      ]);
      expect(JSON.parse(status.stdout).matchesCurrentSnapshot).toBe(true);
      for (const args of [
        [
          "--instructions",
          "Linear issue: WEB-999\n\nCheck the acceptance criteria",
        ],
        ["--issue", "WEB-123"],
      ]) {
        const stale = await run(["review", "status", "--json", ...args]).catch(
          (error) => error,
        );
        expect(stale.code).toBe(4);
        expect(JSON.parse(stale.stdout).matchesCurrentSnapshot).toBe(false);
      }
      const receiptFile = join(
        config,
        `review-${createHash("sha256").update("acme/review-agent").digest("hex")}.json`,
      );
      delete receipt.issue;
      writeFileSync(receiptFile, JSON.stringify(receipt));
      const manual = await run([
        "review",
        "status",
        "--json",
        "--instructions",
        String(admittedSnapshot.instructions),
      ]);
      expect(JSON.parse(manual.stdout).matchesCurrentSnapshot).toBe(true);
      const replaced = await run([
        "review",
        "status",
        "--json",
        "--instructions",
        "Check the acceptance criteria",
      ]).catch((error) => error);
      expect(replaced.code).toBe(4);
      // A review continues from the server's choice by default.
      const sent = () =>
        requests.filter((r) => r.method === "POST").at(-1)?.body as {
          snapshot: { fresh?: boolean; predecessorId?: string };
        };
      const continued = await run(["review", `--${format}`]);
      expect(continued.stderr).toContain(
        `Continuing from your review ${earlier} of this branch. Use --fresh to review without it.`,
      );
      expect(sent().snapshot).not.toHaveProperty("fresh");
      expect(sent().snapshot).not.toHaveProperty("predecessorId");
      const fresh = await run(["review", `--${format}`, "--fresh"]);
      expect(fresh.stderr).not.toContain("Continuing from");
      expect(sent().snapshot.fresh).toBe(true);
      // A resume of the fresh review names no earlier review.
      const freshId = (sent() as unknown as { id: string }).id;
      const again = await run(["review", "--resume", freshId, "--json"]);
      expect(again.stderr).not.toContain("Continuing from");
      const posts = requests.length;
      const both = await run([
        "review",
        `--${format}`,
        "--fresh",
        "--predecessor",
        earlier,
      ]).catch((error) => error);
      expect(both.code).toBe(2);
      expect(requests).toHaveLength(posts);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      rmSync(root, { recursive: true, force: true });
    }
  },
  // It starts the CLI several times, and each start polls for real.
  30_000,
);

it("lists generated files under their own heading in the text report", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        id: "c597de6c-949b-4367-841a-e98db01fcfef",
        status: "completed",
        treeSha: "a".repeat(40),
        result: { score: 5, scoreReasons: [], findings: [], summary: "Clean." },
        generatedFiles: ["packages/db/migrations/1/snapshot.json"],
        baseGeneratedFiles: ["packages/db/migrations/0/snapshot.json"],
        links: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No server");
    const result = await execute(
      process.execPath,
      [
        resolve("cli/air.mjs"),
        "review",
        "show",
        "c597de6c-949b-4367-841a-e98db01fcfef",
        "--text",
      ],
      {
        env: {
          ...process.env,
          AIR_SERVER: `http://127.0.0.1:${address.port}`,
          AIR_TOKEN: "test-service-token",
        },
      },
    );
    expect(result.stdout).toContain(
      "Not reviewed (generated):\n- packages/db/migrations/1/snapshot.json\n",
    );
    expect(result.stdout).toContain(
      "Not reviewed (generated), from the uploaded base:\n- packages/db/migrations/0/snapshot.json\n",
    );
  } finally {
    server.close();
  }
});

it.each([
  { served: "9.0.0", status: 200, notices: 1 },
  { served: "9.0.0", status: 503, notices: 1 },
  { served: ownVersion, status: 200, notices: 0 },
  { served: "0.0.1", status: 200, notices: 0 },
  { served: null, status: 200, notices: 0 },
])(
  "prints the newer-CLI notice $notices time for header $served (HTTP $status)",
  async ({ served, status, notices }) => {
    const server = createServer((_req, res) => {
      if (served) res.setHeader("x-air-cli-version", served);
      res.statusCode = status;
      res.end(JSON.stringify({ login: "someone" }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No server");
      const result = await execute(
        process.execPath,
        [resolve("cli/air.mjs"), "whoami"],
        {
          env: {
            ...process.env,
            AIR_SERVER: `http://127.0.0.1:${address.port}`,
            AIR_TOKEN: "test-token",
            AIR_TOKEN_FILE: "",
            AIR_AUTH: "",
          },
        },
      ).catch((error) => error);
      expect(result.stderr.split("A newer AIR CLI").length - 1).toBe(notices);
      if (notices)
        expect(result.stderr).toContain(
          "A newer AIR CLI (9.0.0) is available. Update it with: npm install --global ./cli in a current checkout of the review agent.",
        );
      if (status === 200) expect(JSON.parse(result.stdout)).toBeTruthy();
    } finally {
      await new Promise<void>((done, fail) =>
        server.close((error) => (error ? fail(error) : done())),
      );
    }
  },
);

it("fails until the recorded CLI version and hash are updated", () => {
  const recorded = {
    version: "0.6.0",
    hash: "2e5393343482ca1ffe7178dd837fd907528a2b6d7e282684c1b7949bbcb2c1e6",
  };
  const hash = createHash("sha256")
    .update(readFileSync("cli/air.mjs"))
    .update(readFileSync("cli/snapshot.mjs"))
    .digest("hex");
  const version = JSON.parse(readFileSync("cli/package.json", "utf8")).version;
  expect(
    { version, hash },
    "cli/air.mjs or cli/snapshot.mjs changed: raise the version in cli/package.json, then update this recorded pair",
  ).toEqual(recorded);
});
