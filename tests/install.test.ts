import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "eve/tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import channel from "../agent/channels/github";
import { environment } from "../agent/sandbox";
import checkoutPr from "../agent/tools/checkout_pr";
import checkoutSnapshot from "../agent/tools/checkout_snapshot";
import startChecks from "../agent/tools/start_checks";
// Eve's own session context, so its real checkout at turn start runs here.
import {
  ContextContainer,
  contextStorage,
} from "../node_modules/eve/dist/src/context/container.js";
import {
  SandboxKey,
  SessionKey,
} from "../node_modules/eve/dist/src/context/keys.js";
import { enterSessionProjectionAt } from "../node_modules/eve/dist/src/harness/session-machine/current.js";

const REPO = "acme/shop";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const SINCE = "c".repeat(40);
const TIMEOUT = 1_800_000;

// Vercel's side of one sandbox. A VM lives until a stop, and each install
// process lives as long as its VM, also when it detached from its job.
const vercel = vi.hoisted(() => ({
  vm: null as { startedAt: Date; timeout: number; installs: number } | null,
  token: false,
  failedStops: 0,
  failedMark: false,
  stopsAfterMark: false,
  resends: false,
  env: {},
  conflict: false,
  steps: [] as string[],
  exposed: [] as string[],
  shell: null as ((command: string) => Promise<unknown>) | null,
  git: null as ((command: string) => Promise<unknown>) | null,
  diff: { exitCode: 0, stdout: "" },
  lostSince: false,
  changed: "",
  cli: false,
  installCommand: "pnpm install",
}));

function vm() {
  vercel.vm ??= { startedAt: new Date(), timeout: TIMEOUT, installs: 0 };
  return vercel.vm;
}

function step(name: string) {
  vercel.steps.push(name);
  if (vercel.token && vm().installs > 0) vercel.exposed.push(name);
}

const sandbox = {
  name: "eve-sbx-test",
  resolvePath: (path: string) => path,
  async setNetworkPolicy(policy: unknown) {
    vercel.token = policy !== "allow-all";
    step(vercel.token ? "token" : "reset");
  },
  async run({ command }: { command: string }) {
    vm();
    const ok = { exitCode: 0, stdout: "", stderr: "" };
    if (command.includes("setsid")) {
      vm().installs += 1;
      step("install");
    }
    if (vercel.shell && command.includes("/tmp/install-"))
      return vercel.shell(command);
    if (command.includes("diff-tree")) {
      step("diff");
      return vercel.git?.(command) ?? { ...ok, ...vercel.diff };
    }
    if (command.includes("fetch")) step("fetch");
    if (command.includes(`cat-file -e ${SINCE}`) && vercel.lostSince)
      return { ...ok, exitCode: 128 };
    if (command.includes("diff --name-only"))
      return { ...ok, stdout: vercel.changed };
    if (command.includes("merge-tree") && vercel.conflict)
      return { ...ok, exitCode: 1, stdout: "tree\0agent/a.ts\0" };
    if (command.includes("air-snapshot.py")) return { ...ok, stdout: HEAD };
    return ok;
  },
  async writeTextFile() {},
  async stop() {
    if (vercel.failedStops > 0) {
      vercel.failedStops -= 1;
      throw new Error("Vercel is unavailable");
    }
    vercel.vm = null;
    vercel.steps.push("stop");
  },
};

vi.mock("@vercel/sandbox", () => ({
  Sandbox: {
    get: async () => {
      const current = vm();
      return {
        vcpus: 4,
        timeout: TIMEOUT,
        currentSession: () => ({
          startedAt: current.startedAt,
          timeout: current.timeout,
          extendTimeout: async (ms: number) => {
            if (vercel.failedMark) throw new Error("Vercel is unavailable");
            current.timeout += ms;
            if (vercel.stopsAfterMark) vercel.vm = null;
          },
          // A VM's own command never starts another VM, as a sandbox's does.
          runCommand: async (launch: { args: string[]; env: object }) => {
            if (vercel.vm !== current) throw new Error("The VM stopped");
            vercel.env = launch.env;
            if (vercel.resends) await sandbox.run({ command: launch.args[1] });
            return sandbox.run({ command: launch.args[1] });
          },
        }),
      };
    },
  },
}));
vi.mock("@vercel/connect", async (original) => ({
  ...(await original<typeof import("@vercel/connect")>()),
  getToken: async () => "token",
}));
vi.mock("@vercel/connect/eve", () => ({
  connectGitHubCredentials: () => ({ webhookVerifier: async () => true }),
}));
vi.mock("../agent/lib/settings", async (original) => ({
  ...(await original<typeof import("../agent/lib/settings")>()),
  reviewProfile: async () => ({
    sandboxVcpus: 4,
    nodeVersion: "24.22.1",
    packageManager: "pnpm@11.18.0",
    rustToolchain: null,
    installCommand: vercel.installCommand,
    testCommand: null,
  }),
}));
vi.mock("../agent/lib/cli-snapshot", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-snapshot")>()),
  snapshotSchema: { parse: (payload: unknown) => payload },
  notReviewed: () => [],
}));
vi.mock("../agent/lib/cli-reviews", async (original) => ({
  ...(await original<typeof import("../agent/lib/cli-reviews")>()),
  cliReviewId: () => (vercel.cli ? "review-1" : null),
  cliReview: async () => ({
    id: "review-1",
    actor: "github:5",
    payload: {
      repo: REPO,
      branch: "feature",
      baseSha: BASE,
      treeSha: HEAD,
      instructions: "",
      files: [],
    },
  }),
}));

let eve: InstanceType<typeof ContextContainer>;

// A session whose saved state is empty, as after a crash in its first step.
function newSession() {
  eve = new ContextContainer();
  enterSessionProjectionAt(eve, undefined);
  eve.setVirtualContext(SandboxKey, {
    environment,
    get: async () => {
      vm();
      return sandbox;
    },
    stop: () => sandbox.stop(),
  } as never);
}

// Each turn starts a second after the one before it.
function newTurn(turnId: string) {
  vi.setSystemTime(Date.now() + 1_000);
  eve.setVirtualContext(SessionKey, {
    sessionId: "session-1",
    turn: { id: turnId, sequence: 0 },
    auth: { current: null, initiator: null },
  });
}

const call = <I, O>(
  tool: { execute: (input: I, ctx: ToolContext) => O },
  turnId = "turn-1",
  input = {} as I,
) =>
  contextStorage.run(eve, () =>
    tool.execute(input, {
      session: {
        id: "session-1",
        turn: { id: turnId },
        auth: { current: { principalId: "github:5", attributes: {} } },
      },
      messages: [
        {
          role: "user",
          content: `Review pull request #7.\n\nRepository: ${REPO}\nBase SHA: ${BASE}\nHead SHA: ${HEAD}`,
        },
      ],
      getSandbox: async () => {
        vm();
        return sandbox;
      },
    } as unknown as ToolContext),
  );

// The start of a GitHub turn, with Eve's real checkout behind the guard.
function turnStarted() {
  const { adapter } = channel as unknown as {
    adapter: Record<string, (...args: unknown[]) => unknown>;
  };
  const state = {
    conversationKind: "pull_request",
    owner: "acme",
    repo: "shop",
    installationId: 2,
    issueNumber: 7,
    pullRequestNumber: 7,
    headRef: "feature",
    headSha: HEAD,
    baseRef: "main",
    baseSha: BASE,
    defaultBranch: "main",
    checkoutPath: null,
  };
  return contextStorage.run(eve, () =>
    adapter["turn.started"](
      {
        type: "turn.started",
        data: { turnId: "turn", cause: { deliveryId: "d" }, follows: null },
      },
      adapter.createAdapterContext({ state, ctx: eve, session: {} }),
    ),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  Object.assign(vercel, {
    vm: null,
    token: false,
    failedStops: 0,
    failedMark: false,
    stopsAfterMark: false,
    resends: false,
    env: {},
    conflict: false,
    steps: [],
    exposed: [],
    shell: null,
    git: null,
    diff: { exitCode: 0, stdout: "" },
    lostSince: false,
    changed: "",
    cli: false,
    installCommand: "pnpm install",
  });
  vi.stubGlobal("fetch", async () => Response.json({}));
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  newSession();
  newTurn("turn-1");
});

afterEach(() => {
  expect(vercel.exposed).toEqual([]);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the install never runs while the firewall allows a GitHub token", () => {
  it("starts after the checkout's last token step, and the next checkout stops it before its first", async () => {
    await expect(call(checkoutPr)).resolves.toMatchObject({
      install: {
        command: "pnpm install",
        folder: expect.stringMatching(/^\/tmp\/install-[0-9a-f-]+$/),
      },
    });
    const checkout = ["reset", "token", "fetch", "reset", "diff", "install"];
    expect(vercel.steps).toEqual(checkout);

    await call(checkoutPr);
    expect(vercel.steps).toEqual([...checkout, "stop", ...checkout]);
  });

  it("holds the same order for a CLI snapshot", async () => {
    vercel.cli = true;
    const checkout = ["token", "fetch", "reset", "diff", "install"];
    await call(checkoutSnapshot);
    await call(checkoutSnapshot);
    expect(vercel.steps).toEqual([...checkout, "stop", ...checkout]);
  });

  it("starts no install on a head with a conflict or without an install command", async () => {
    vercel.conflict = true;
    await expect(call(checkoutPr)).resolves.toMatchObject({
      conflicts: ["agent/a.ts"],
      diff: null,
      install: null,
    });
    vercel.conflict = false;
    vercel.installCommand = "";
    await expect(call(checkoutPr)).resolves.toMatchObject({ install: null });
    expect(vercel.steps).not.toContain("install");
    expect(vercel.steps).not.toContain("stop");
    await expect(call(startChecks)).resolves.toEqual({ started: true });
  });

  it("starts no install in a VM that replaced the marked one", async () => {
    vercel.stopsAfterMark = true;
    await expect(call(checkoutPr)).rejects.toThrow("The VM stopped");
    expect(vercel.steps).not.toContain("install");
  });

  it("keeps the checkout when it cannot mark the VM", async () => {
    vercel.failedMark = true;
    await expect(call(checkoutPr)).resolves.toMatchObject({
      headSha: HEAD,
      install: null,
    });
    expect(vercel.steps).not.toContain("install");
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      [
        JSON.stringify({
          event: "install.unstarted",
          sessionId: "session-1",
          repository: REPO,
          pullRequest: 7,
        }),
      ],
    ]);
    await expect(call(startChecks)).resolves.toEqual({ started: true });
  });

  it("refuses a checkout beside another one, and allows the next", async () => {
    const results = await Promise.allSettled([
      call(checkoutPr),
      call(checkoutPr),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    await expect(call(checkoutPr)).resolves.toMatchObject({
      install: expect.anything(),
    });
  });

  it("allows no token when it cannot stop the earlier install", async () => {
    await call(checkoutPr);
    vercel.steps.length = 0;
    vercel.failedStops = 1;
    await expect(call(checkoutPr)).rejects.toThrow("Vercel is unavailable");
    expect(vercel.steps).toEqual([]);
  });

  // Eve runs a crashed step again with the state from before it, in the VM
  // that the crashed attempt left.
  it.each([
    ["checkout_pr", checkoutPr],
    ["checkout_snapshot", checkoutSnapshot],
  ] as const)(
    "stops the install of a crashed step before %s runs again",
    async (name, tool) => {
      vercel.cli = name === "checkout_snapshot";
      await call(tool as typeof checkoutPr);
      newSession();
      newTurn("turn-1");
      vercel.steps.length = 0;
      await call(tool as typeof checkoutPr);
      expect(vercel.steps[0]).toBe("stop");
    },
  );
});

describe("the start of a GitHub turn", () => {
  it("runs Eve's checkout in the VM that the turn opened", async () => {
    await turnStarted();
    expect(vercel.steps).toContain("token");
    expect(vercel.steps).not.toContain("stop");
    await call(checkoutPr);
    expect(vercel.steps).not.toContain("stop");
  });

  // The stop at the end of the earlier turn failed, or Eve runs a crashed
  // first step again.
  it("stops the VM that an earlier turn left before Eve's checkout allows the token", async () => {
    await turnStarted();
    await call(checkoutPr);
    newTurn("turn-2");
    vercel.steps.length = 0;
    vercel.failedStops = 1;
    await turnStarted();
    expect(vercel.steps).toEqual(["stop", "token", "fetch", "fetch", "reset"]);
  });

  it("skips Eve's checkout when the stop fails twice", async () => {
    await turnStarted();
    await call(checkoutPr);
    newTurn("turn-2");
    vercel.steps.length = 0;
    vercel.failedStops = 2;
    await turnStarted();
    expect(vercel.steps).toEqual(["reset"]);
    expect(vi.mocked(console.warn).mock.calls).toEqual([
      [
        JSON.stringify({
          event: "github.checkout_skipped",
          repository: REPO,
          pullRequest: 7,
          headSha: HEAD,
        }),
      ],
    ]);
  });
});

// A VM whose timeout differs from its sandbox's counts as one where an install
// ran. Eve extends a VM's timeout during long work, so such a VM can stop
// before a checkout without an install. Eve never shortens a timeout, so no
// marked VM loses its mark.
it("extends a VM's timeout only to mark an install", () => {
  const callers = (root: string, skip: string) =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => /\.[jt]s$/.test(file) && !file.startsWith(skip))
      .filter((file) =>
        readFileSync(join(root, file), "utf8").includes("extendTimeout("),
      );
  expect(callers("agent", "-")).toEqual(["lib/sandbox.ts"]);
  expect(callers("node_modules/eve/dist/src", "compiled/")).toEqual([
    "sandbox/runtime/bindings/vercel-timeout.js",
  ]);
});

describe("the diff that a checkout returns", () => {
  let workspace: string;
  let git: (...args: string[]) => string;
  let shas: { base: string; head: string };
  const folders: string[] = [];

  // The checkout's and the install's own shell text, on a real repository.
  const real = (command: string) =>
    new Promise((resolve) => {
      const script = command
        .replace("setsid ", "")
        .replaceAll("/workspace", workspace)
        .replaceAll(BASE, shas.base)
        .replaceAll(HEAD, shas.head);
      execFile(
        "bash",
        ["-c", script],
        { cwd: workspace, maxBuffer: 10_000_000 },
        (error, stdout, stderr) =>
          resolve({ exitCode: error?.code ?? 0, stdout, stderr }),
      );
    });

  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "install-diff-"));
    git = (...args) =>
      execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    vercel.git = real;
    vercel.shell = real;
  });

  afterEach(() => {
    for (const folder of [workspace, ...folders.splice(0)])
      rmSync(folder, { recursive: true, force: true });
  });

  // A PR whose branch left main before main's last commit.
  function pullRequest(files: Record<string, string>, stage = () => {}) {
    const write = (name: string, text: string) => {
      mkdirSync(join(workspace, name, ".."), { recursive: true });
      writeFileSync(join(workspace, name), text);
    };
    write("app.ts", "safe();\n");
    git("add", ".");
    git("commit", "-qm", "start");
    git("switch", "-qc", "feature");
    for (const [name, text] of Object.entries(files)) write(name, text);
    git("add", ".");
    stage();
    git("commit", "-qm", "change");
    const head = git("rev-parse", "HEAD");
    git("switch", "-q", "main");
    write("main-only.ts", "later();\n");
    git("add", ".");
    git("commit", "-qm", "main");
    shas = { base: git("rev-parse", "HEAD"), head };
    git("checkout", "-q", "--detach", head);
  }

  async function checkout(tool: typeof checkoutPr | typeof checkoutSnapshot) {
    const result = (await call(tool as typeof checkoutPr)) as unknown as {
      diff: string | null;
      note?: string;
      install: { folder: string } | null;
    };
    if (result.install) folders.push(result.install.folder);
    return result;
  }

  it.each([
    ["checkout_pr", checkoutPr],
    ["checkout_snapshot", checkoutSnapshot],
  ])(
    "holds the change that a lifecycle script hides from Git after %s",
    async (name, tool) => {
      vercel.cli = name === "checkout_snapshot";
      pullRequest({ "app.ts": "unsafe();\n", "evade.sh": "hide the change\n" });
      vercel.installCommand = [
        `fake=$(echo fake | git commit-tree "${BASE}^{tree}" -p ${BASE})`,
        `git replace ${HEAD} $fake`,
        `git checkout -q --detach -f ${HEAD}`,
      ].join(" && ");

      const { diff } = await checkout(tool);
      await expect(call(startChecks)).resolves.toMatchObject({
        install: { exitCode: 0 },
      });

      expect(git("diff", `${shas.base}...${shas.head}`)).toBe("");
      expect(readFileSync(join(workspace, "app.ts"), "utf8")).toBe("safe();\n");
      expect(diff).toContain("-safe();\n+unsafe();\n");
      expect(diff).toContain("+hide the change\n");
      expect(diff).not.toContain("main-only.ts");
    },
  );

  it("holds each changed file when the PR's own Git files and the config hide some", async () => {
    pullRequest(
      {
        ".gitattributes":
          "*.ts -diff linguist-generated\n*.sh binary\n*.md diff=fold\n",
        ".gitmodules":
          '[submodule "dep"]\n\tpath = dep\n\turl = https://example.com/dep\n\tignore = all\n',
        "app.ts": "unsafe();\n",
        "nul.js": "zero(\0);\n",
        "run.sh": "run\n",
        "text.md": "text\n",
      },
      () =>
        git(
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${git("rev-parse", "main")},dep`,
        ),
    );
    git("config", "diff.external", "false");
    git("config", "diff.noprefix", "true");
    git("config", "diff.context", "0");
    git("config", "diff.fold.textconv", "echo folded");
    git("config", "diff.fold.command", "false");

    const { diff } = await checkout(checkoutPr);

    const files = [...(diff ?? "").matchAll(/^diff --git a\/(\S+) b\//gm)];
    expect(files.map(([, file]) => file)).toEqual([
      ".gitattributes",
      ".gitmodules",
      "app.ts",
      "dep",
      "nul.js",
      "run.sh",
      "text.md",
    ]);
    for (const line of ["unsafe();", "zero(\0);", "run", "text"])
      expect(diff).toContain(`\n+${line}\n`);
    expect(diff).toContain("\n+Subproject commit ");
  });

  it.each([
    [70_000, true],
    [100_001, false],
    [2_000_000, false],
  ])(
    "starts an install beside a file of %i characters: %s",
    async (length, starts) => {
      pullRequest({ "big.ts": `${"é".repeat(length)}\n` });
      vercel.installCommand = "true";
      const { diff, note, install } = await checkout(checkoutPr);
      if (starts) {
        expect(diff).toContain(`+${"é".repeat(length)}\n`);
        expect(install).not.toBeNull();
        expect(note).toBeUndefined();
        return;
      }
      expect({ diff, install }).toEqual({ diff: null, install: null });
      expect(note).toContain("more than 100000 characters");
      expect(vercel.steps).not.toContain("install");
      await expect(call(startChecks)).resolves.toEqual({ started: true });
    },
  );

  it.each([
    [{ exitCode: 0, stdout: "+".repeat(100_000) }, true],
    [{ exitCode: 0, stdout: "+".repeat(100_001) }, false],
    [{ exitCode: 128, stdout: "" }, false],
  ])(
    "starts an install only with the whole diff: case %#",
    async (read, starts) => {
      vercel.git = null;
      vercel.shell = null;
      vercel.diff = read;
      const { diff, install } = await checkout(checkoutPr);
      expect(diff).toBe(starts ? read.stdout : null);
      expect(install !== null).toBe(starts);
      expect(vercel.steps.includes("install")).toBe(starts);
    },
  );
});

describe("a review after an earlier one in the same sandbox", () => {
  it.each([
    ["a list", { changed: "app.ts\0" }, ["app.ts"], false],
    ["an empty list", { changed: "" }, [], false],
    ["null", { lostSince: true }, null, true],
  ])(
    "stops the earlier install, and starts another only in a full review: changedSince is %s",
    async (_name, state, changedSince, starts) => {
      await call(checkoutPr);
      newTurn("turn-2");
      vercel.steps = [];
      Object.assign(vercel, state, { diff: { exitCode: 0, stdout: "+a\n" } });

      const result = (await call(checkoutPr, "turn-2", {
        sinceSha: SINCE,
      })) as unknown as Record<string, unknown>;

      expect(vercel.steps[0]).toBe("stop");
      expect(result.changedSince).toEqual(changedSince);
      expect(vercel.steps.includes("install")).toBe(starts);
      if (starts) {
        expect(result).toMatchObject({ diff: "+a\n", install: {} });
        expect(result.note).toBeUndefined();
        return;
      }
      expect(result).toMatchObject({ diff: null, install: null });
      expect(result.note).toContain("the later-review rules name");
      await expect(call(startChecks, "turn-2")).resolves.toEqual({
        started: true,
      });
    },
  );
});

describe("start_checks", () => {
  let workspace: string;
  const folders: string[] = [];

  // Runs the install's and the wait's own shell text. macOS has no setsid.
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), "install-test-"));
    writeFileSync(join(workspace, "marker"), "");
    vercel.shell = (command) =>
      new Promise((resolve) => {
        const script = command
          .replace("setsid ", "")
          .replace("-lt 180", "-lt 2");
        execFile(
          "bash",
          ["-c", script],
          { cwd: workspace, env: { ...process.env, ...vercel.env } },
          (error, stdout, stderr) =>
            resolve({ exitCode: error ? 1 : 0, stdout, stderr }),
        );
      });
  });

  afterEach(() => {
    for (const folder of [workspace, ...folders.splice(0)])
      rmSync(folder, { recursive: true, force: true });
  });

  async function checksAfter(installCommand: string) {
    vercel.installCommand = installCommand;
    const { install } = (await call(checkoutPr)) as {
      install: { folder: string };
    };
    folders.push(install.folder);
    return { install, checks: await call(startChecks) };
  }

  it("gives the exit code, the seconds, and the output of a finished install", async () => {
    const { checks } = await checksAfter("ls marker && echo secret-output");
    expect(checks).toEqual({
      started: true,
      install: {
        exitCode: 0,
        seconds: expect.any(Number),
        output: "marker\nsecret-output\n",
      },
    });
    const line = vi
      .mocked(console.info)
      .mock.calls.map(([text]) => String(text))
      .find((text) => text.includes("install.finished"));
    expect(JSON.parse(line ?? "")).toEqual({
      event: "install.finished",
      sessionId: "session-1",
      repository: REPO,
      pullRequest: 7,
      reviewId: null,
      exitCode: 0,
      seconds: expect.any(Number),
    });
  });

  it("gives the exit code and the errors of a failed install", async () => {
    const { checks } = await checksAfter("echo broken >&2; exit 3");
    expect(checks).toMatchObject({
      install: { exitCode: 3, output: "broken\n" },
    });
  });

  it("runs one install in Eve's environment when the SDK sends the launch again", async () => {
    vercel.resends = true;
    const { checks } = await checksAfter(
      'echo "$AI_AGENT" >>runs; sleep 1; cat runs',
    );
    expect(checks).toMatchObject({ install: { exitCode: 0, output: "eve\n" } });
  });

  it("gives the exit code of a command that bash cannot read", async () => {
    const { checks } = await checksAfter("echo 'open");
    expect(checks).toMatchObject({
      install: { exitCode: expect.any(Number), output: expect.any(String) },
    });
    expect(checks).not.toMatchObject({ install: { exitCode: 0 } });
  });

  it("never reads the exit code from the output", async () => {
    vercel.installCommand = "echo 0 5; sleep 5";
    const { install } = (await call(checkoutPr)) as {
      install: { folder: string };
    };
    folders.push(install.folder);
    writeFileSync(join(install.folder, "exit"), "");
    await expect(call(startChecks)).resolves.toMatchObject({
      install: { running: true, output: "0 5\n" },
    });
  });

  it("gives the folder of an install that still runs after the wait", async () => {
    const { install, checks } = await checksAfter("echo begun; sleep 5");
    expect(checks).toEqual({
      started: true,
      install: { running: true, folder: install.folder, output: "begun\n" },
    });
  });

  it("returns only that the checks started when this turn started no install", async () => {
    await expect(call(startChecks)).resolves.toEqual({ started: true });
    await checksAfter("true");
    await expect(call(startChecks, "turn-2")).resolves.toEqual({
      started: true,
    });
  });
});
