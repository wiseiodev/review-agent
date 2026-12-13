import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  brokenByPush,
  runAtBothHeads,
  type TestSandbox,
} from "../agent/lib/two-head";

// A real repository with two commits, so the test proves what the commands
// do, not which commands the tool wrote. `value.txt` holds what each check
// tests: the last reviewed head has `good`, and the push changes it.
let repo: string;
let lastHead: string;
const git = (...args: string[]) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const commit = (value: string, files: Record<string, string> = {}) => {
  writeFileSync(join(repo, "value.txt"), `${value}\n`);
  for (const [path, content] of Object.entries(files)) {
    writeFileSync(join(repo, path), content);
  }
  git("add", "-A");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    value,
  );
  return git("rev-parse", "HEAD");
};
const sandbox: TestSandbox = {
  async run({ command }) {
    try {
      const stdout = execFileSync("bash", ["-c", command], {
        encoding: "utf8",
        stdio: "pipe",
      });
      return { exitCode: 0, stdout, stderr: "" };
    } catch (error) {
      const failed = error as {
        status?: number;
        stderr?: string;
        stdout?: string;
      };
      return {
        exitCode: failed.status ?? 1,
        stdout: failed.stdout ?? "",
        stderr: failed.stderr ?? "",
      };
    }
  },
  async writeTextFile({ path, content }) {
    writeFileSync(path, content);
  },
};
const nodeTest = (body: string) =>
  `import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
test("value", async () => {
${body}
});
`;
const holds = (value: string) =>
  nodeTest(`assert.equal(fs.readFileSync("value.txt","utf8"), "${value}\\n");`);
const GOOD = holds("good");
// Fails on its first run in a repository: it passes once the branch exists.
const BRANCH =
  'const {spawnSync} = await import("node:child_process"); if (spawnSync("git",["branch","seen-before"]).status !== 0) return; assert.fail();';
const PATH = "checks/value.test.mjs";
interface Finding {
  path?: string;
  testCommand?: string;
  command?: string;
}
const run = (headSha: string, content = GOOD, finding: Finding = {}) => {
  const { path = PATH, testCommand } = finding;
  return runAtBothHeads(
    sandbox,
    {
      lastHead,
      headSha,
      testCommand,
      reproduction: {
        command: finding.command ?? `node --test ${path}`,
        exitCode: 1,
        output: "",
        test: { path, content },
      },
    },
    repo,
  );
};
const refused = (reason: string) => ({
  ran: false,
  reason: expect.stringContaining(reason),
});

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "air-two-head-"));
  execFileSync("git", ["init", "-q", repo]);
  lastHead = commit("good");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

it("admits a test that passes at the last reviewed head and fails at this head", async () => {
  const head = commit("broken");
  const test = await run(head);
  expect(test).toEqual({ ran: true, exitAtLastHead: 0, exitAtHead: 1 });
  expect(brokenByPush(test)).toBe(true);
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
});

it("refuses a defect that the last reviewed head also had", async () => {
  const head = commit("broken");
  const test = await run(head, holds("fixed"));
  expect(test).toEqual({ ran: true, exitAtLastHead: 1, exitAtHead: 1 });
  expect(brokenByPush(test)).toBe(false);
});

it("refuses a test that passes at both heads", async () => {
  const head = commit("good", { "other.txt": "changed\n" });
  const test = await run(head);
  expect(test).toEqual({ ran: true, exitAtLastHead: 0, exitAtHead: 0 });
  expect(brokenByPush(test)).toBe(false);
});

it("runs no test without the last reviewed head", async () => {
  const head = commit("broken");
  lastHead = "0".repeat(40);
  const test = await run(head);
  expect(test).toMatchObject({ ran: false });
  expect(brokenByPush(test)).toBe(false);
  expect(git("rev-parse", "HEAD")).toBe(head);
});

it("refuses a test file that a head has, or that leaves the checkout", async () => {
  const head = commit("broken");
  for (const path of [
    "value.txt",
    "../outside.mjs",
    ".git/hooks/x",
    "a b.js",
  ]) {
    expect(await run(head, GOOD, { path })).toMatchObject({ ran: false });
  }
  expect(readFileSync(join(repo, "value.txt"), "utf8")).toBe("broken\n");
});

it("refuses a command that runs another test than its test file", async () => {
  const other = (value: string) => ({ "other.test.mjs": holds(value) });
  lastHead = commit("good", other("good"));
  const head = commit("good", other("fixed"));
  const command = "node --test other.test.mjs";
  expect(await run(head, GOOD, { command })).toEqual(
    refused(`Send \`node --test ${PATH}\``),
  );
  expect(await run(head, GOOD, { command })).toEqual(
    refused("settings need a test command"),
  );
});

it("starts each run without what the other run wrote", async () => {
  writeFileSync(join(repo, ".gitignore"), "cache\nseen\ndir\nroot\n");
  lastHead = commit("broken");
  const head = commit("broken", { "other.txt": "changed\n" });
  writeFileSync(join(repo, "seen"), "no\n");
  mkdirSync(join(repo, "dir"));
  symlinkSync(join(repo, "dir"), join(repo, "cache"));
  symlinkSync(repo, join(repo, "root"));
  for (const body of [
    'if (fs.existsSync("new")) return; fs.writeFileSync("new",""); assert.fail();',
    'if (fs.readFileSync("seen","utf8") === "yes") return; fs.writeFileSync("seen","yes"); assert.fail();',
    'if (fs.existsSync("cache/x")) return; fs.writeFileSync("cache/x",""); assert.fail();',
    'if (fs.existsSync("root/y")) return; fs.writeFileSync("root/y",""); assert.fail();',
    BRANCH,
  ]) {
    expect(await run(head, nodeTest(body))).toEqual({
      ran: true,
      exitAtLastHead: 1,
      exitAtHead: 1,
    });
  }
  expect(readFileSync(join(repo, "seen"), "utf8")).toBe("no\n");
  expect(existsSync(join(repo, "dir/x"))).toBe(false);
  expect(git("branch", "--list", "seen-before")).toBe("");
});

it("refuses a run that writes into the review's checkout", async () => {
  const head = commit("broken", { "other.txt": "changed\n" });
  const marker = JSON.stringify(join(repo, "marker"));
  const body = `if (fs.existsSync(${marker})) return; fs.writeFileSync(${marker},""); assert.fail();`;
  expect(await run(head, nodeTest(body))).toEqual(
    refused("wrote into the review's checkout"),
  );
});

it("keeps the review's checkout when the test changes tracked files", async () => {
  const head = commit("broken");
  const content = nodeTest(
    'fs.writeFileSync("value.txt","changed"); assert.fail();',
  );
  const test = await run(head, content);
  expect(test).toEqual({ ran: true, exitAtLastHead: 1, exitAtHead: 1 });
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
});

it("refuses a run whose report does not show that the file ran a test", async () => {
  const head = commit("broken");
  for (const content of [
    "",
    'import "./missing.mjs";\n',
    'import test from "node:test";\ntest.skip("value", () => {});\n',
    'import {describe} from "node:test";\ndescribe("value", () => {});\n',
    // The test passes, and the runner then exits with an error.
    `${nodeTest("")}process.on("exit", () => { process.exitCode = 1; });\n`,
  ]) {
    expect(await run(head, content)).toEqual(refused("report at this head"));
  }
  const bash = { testCommand: "bash <file>", command: `bash ${PATH}` };
  expect(await run(head, GOOD, bash)).toEqual(refused("starts none of them"));
  const two = {
    testCommand: "node --test extra.test.mjs <file>",
    command: `node --test extra.test.mjs ${PATH}`,
  };
  writeFileSync(join(repo, "extra.test.mjs"), nodeTest(""));
  expect(await run(head, GOOD, two)).toEqual(refused("report at this head"));
});

it("takes the runner from the test command, not from the file's path", async () => {
  const head = commit("broken");
  const path = "checks/vitest-config.test.mjs";
  expect(await run(head, GOOD, { path })).toEqual({
    ran: true,
    exitAtLastHead: 0,
    exitAtHead: 1,
  });
});

it("names a Cargo test target and its package in the command", async () => {
  mkdirSync(join(repo, "crates/api"), { recursive: true });
  const head = commit("broken", {
    "Cargo.toml": '[workspace]\nmembers = ["crates/api"]\n',
    "crates/api/Cargo.toml":
      '[package]\nauthors = ["a"]\nname = "api"\n\n[[test]]\nname = "x"\n',
  });
  const testCommand = "cargo test --workspace --locked <filter>";
  const path = "crates/api/tests/new.rs";
  expect(await run(head, "", { path, testCommand })).toEqual(
    refused("Send `cd crates/api && cargo test --locked -p api --test new`"),
  );
  // Only the whole flag goes.
  expect(
    await run(head, "", {
      path,
      testCommand: "cargo test --all-features <filter>",
    }),
  ).toEqual(
    refused("`cd crates/api && cargo test --all-features -p api --test new`"),
  );
  // TOML also allows a comment, indentation, and single quotes.
  lastHead = commit("good", {
    "crates/api/Cargo.toml": "  [package] # the API\n  name = 'api'\n",
  });
  expect(await run(commit("broken"), "", { path, testCommand })).toEqual(
    refused("-p api --test new"),
  );
  for (const path of [PATH, "tests/new.rs", "src/tests/new.rs"]) {
    expect(await run(head, "", { path, testCommand })).toEqual(
      refused("`tests` folder of a package"),
    );
  }
});

const vitest = () => {
  symlinkSync(join(process.cwd(), "node_modules"), join(repo, "node_modules"));
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
};
const assertion = `import {readFileSync} from "node:fs";
import {expect, it} from "vitest";
it("value", () => expect(readFileSync(new URL("../../../value.txt", import.meta.url),"utf8")).toBe("good\\n"));
`;

it("refuses a package filter that matches nothing at the last reviewed head", async () => {
  vitest();
  const named = (name: string) => ({
    "packages/api/package.json": `{"name":"${name}"}`,
    "pnpm-workspace.yaml": "packages:\n  - packages/*\n",
    "package.json": '{"name":"root","type":"module"}',
  });
  mkdirSync(join(repo, "packages/api/src"), { recursive: true });
  writeFileSync(join(repo, "packages/api/src/package.json"), "{}");
  const path = "packages/api/src/new.test.js";
  const at = (headSha: string) =>
    run(headSha, assertion, {
      path,
      testCommand: "pnpm --filter <package> exec vitest run <file>",
      command: "pnpm --filter api exec vitest run src/new.test.js",
    });
  lastHead = commit("good", named("api"));
  expect(await at(commit("broken"))).toEqual({
    ran: true,
    exitAtLastHead: 0,
    exitAtHead: 1,
  });
  lastHead = commit("broken", named("old-name"));
  expect(await at(commit("broken", named("api")))).toEqual(
    refused("report at the last reviewed head"),
  );
}, 60000);

it("refuses a Vitest setting that selects another tracked test", async () => {
  vitest();
  mkdirSync(join(repo, "test/legacy"), { recursive: true });
  const legacy = (value: string) => ({
    "test/legacy/regression.test.js": assertion.replace("good", value),
    "vitest.config.js": 'export default {test:{dir:"test"}};\n',
    "package.json": '{"type":"module"}',
  });
  lastHead = commit("good", legacy("good"));
  const head = commit("good", legacy("fixed"));
  const content = 'import {it} from "vitest";\nit("value", () => {});\n';
  const at = (path: string) =>
    run(head, content, {
      path,
      testCommand: "pnpm exec vitest run <file>",
      command: `pnpm exec vitest run ${path}`,
    });
  expect(await at("test/regression.test.js")).toEqual(
    refused("report at this head"),
  );
  expect(await at("test/new.test.js")).toEqual({
    ran: true,
    exitAtLastHead: 0,
    exitAtHead: 0,
  });
}, 60000);

it("refuses a Vitest run that exits with an error after its test passes", async () => {
  vitest();
  lastHead = commit("good", { "package.json": '{"type":"module"}' });
  const head = commit("broken");
  const path = "new.test.js";
  const content = `import {readFileSync} from "node:fs";
import {it} from "vitest";
it("value", () => {
  if (readFileSync("value.txt","utf8") === "broken\\n") Promise.reject(new Error("late"));
});
`;
  const test = await run(head, content, {
    path,
    testCommand: "pnpm exec vitest run <file>",
    command: `pnpm exec vitest run ${path}`,
  });
  expect(test).toEqual(refused("report at this head"));
}, 60000);
