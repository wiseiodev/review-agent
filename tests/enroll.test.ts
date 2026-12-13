import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditEvents,
  DEFAULT_RUST_TOOLCHAIN,
  repoSettings,
} from "../agent/lib/db/schema";
import { GitHubReadError } from "../agent/lib/github";
import { enrollRepo } from "../app/_lib/actions";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  githubRead: vi.fn(),
  installedRepo: vi.fn(),
  repoPermission: vi.fn(),
}));

vi.mock("../agent/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("../agent/lib/github", async (original) => ({
  ...(await original<typeof import("../agent/lib/github")>()),
  githubRead: mocks.githubRead,
  installedRepo: mocks.installedRepo,
  repoPermission: mocks.repoPermission,
}));
vi.mock("../app/_lib/user", () => ({ requireUser: async () => "robin" }));
// Each action ends with a redirect, which throws.
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    const query = new URL(url, "http://admin").searchParams;
    throw new Error([...query].map(([k, v]) => `${k}=${v}`).join("&"));
  },
}));

const inserts: { table: unknown; values: Record<string, unknown> }[] = [];

// A database whose settings table already has the rows named here.
function database(enrolled: string[] = []) {
  const tx = {
    insert: (table: unknown) => ({
      values: (values: Record<string, unknown>) => {
        inserts.push({ table, values });
        return Object.assign(Promise.resolve(), {
          onConflictDoNothing: () => ({
            returning: async () =>
              enrolled.includes(values.repo as string) ? [] : [values],
          }),
        });
      },
    }),
  };
  mocks.getDb.mockReturnValue({
    transaction: async (run: (t: typeof tx) => unknown) => run(tx),
  });
}

const enroll = (repo: string) => {
  const form = new FormData();
  form.set("repo", repo);
  return enrollRepo(form);
};

// A default branch with these files. Any other file is GitHub's 404, and a
// file in `failing` gets that status.
function defaultBranch(
  files: Record<string, string>,
  failing: Record<string, number> = {},
) {
  mocks.githubRead.mockImplementation(async (path: string) => {
    const name = path.split("/contents/")[1];
    if (name in files && !(name in failing)) return new Response(files[name]);
    throw new GitHubReadError(path, failing[name] ?? 404);
  });
}

const UNREAD = {
  node: "the Node version (.nvmrc)",
  manager: "the package manager (packageManager in package.json)",
  test: "the test command (the test script in package.json)",
};

const enrolledNotice = (repo: string, unread: string[]) =>
  enroll(repo).then(
    () => {
      throw new Error("enrollRepo did not redirect.");
    },
    (redirect: Error) => {
      expect(redirect.message).toBe(
        `notice=Enrolled ${repo}. Its next PR event starts a review with these settings.${
          unread.length > 0
            ? ` The default branch did not give ${unread.join(", ")}, so ${unread.length === 1 ? "it keeps" : "each keeps"} its default.`
            : ""
        }`,
      );
    },
  );

const savedRow = () =>
  inserts.find((i) => i.table === repoSettings)?.values as Record<
    string,
    unknown
  >;

beforeEach(() => {
  inserts.length = 0;
  mocks.getDb.mockReset();
  mocks.githubRead.mockReset();
  defaultBranch({});
  mocks.installedRepo.mockReset();
  mocks.repoPermission.mockReset().mockResolvedValue("write");
});

describe("enrollRepo", () => {
  it("enrolls a repository that the installation reaches, under GitHub's name", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/Web");

    await expect(enroll(" acme/web ")).rejects.toThrow(
      "notice=Enrolled acme/Web.",
    );
    expect(mocks.installedRepo).toHaveBeenCalledWith("acme/web");
    expect(mocks.repoPermission).toHaveBeenCalledWith("acme/Web", "robin");
    expect(inserts).toEqual([
      { table: repoSettings, values: { repo: "acme/Web" } },
      {
        table: auditEvents,
        values: {
          actor: "robin",
          action: "settings.enroll",
          target: "acme/Web",
          after: { repo: "acme/Web" },
        },
      },
    ]);
  });

  it("enrolls nothing when the installation cannot reach the repository or GitHub fails", async () => {
    database();
    mocks.installedRepo.mockResolvedValue(null);
    await expect(enroll("acme/web")).rejects.toThrow(
      "error=The GitHub App cannot reach acme/web.",
    );

    mocks.installedRepo.mockRejectedValue(new Error("401"));
    await expect(enroll("acme/web")).rejects.toThrow(
      "error=Could not read the GitHub App's repositories.",
    );

    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  // Only a person who can write to the repository on GitHub turns its reviews
  // on.
  it("enrolls nothing for a person without write access", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    mocks.repoPermission.mockResolvedValue("read");
    await expect(enroll("acme/web")).rejects.toThrow(
      "error=You need write access to acme/web on GitHub to change it here.",
    );

    mocks.repoPermission.mockRejectedValue(new Error("502"));
    await expect(enroll("acme/web")).rejects.toThrow(
      "error=Could not read your access to acme/web.",
    );
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  // The default branch sets the profile, and the audit event records
  // it.
  it("sets the profile from the default branch and records it", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({
      ".nvmrc": "v24.18.0\n",
      "package.json": JSON.stringify({
        packageManager: "pnpm@11.24.0",
        scripts: {
          test: "node --test --experimental-test-module-mocks 'tests/**/*.test.mjs'",
        },
      }),
    });

    await enrolledNotice("acme/web", []);

    const row = {
      repo: "acme/web",
      nodeVersion: "24.18.0",
      packageManager: "pnpm@11.24.0",
      testCommand: "node --test --experimental-test-module-mocks <file>",
    };
    expect(inserts).toEqual([
      { table: repoSettings, values: row },
      {
        table: auditEvents,
        values: {
          actor: "robin",
          action: "settings.enroll",
          target: "acme/web",
          after: row,
        },
      },
    ]);
    // No ref, so GitHub reads the default branch and never a PR head.
    expect(mocks.githubRead.mock.calls.map(([path]) => path)).toEqual([
      "/repos/acme/web/contents/.nvmrc",
      "/repos/acme/web/contents/package.json",
      "/repos/acme/web/contents/Cargo.toml",
    ]);
  });

  // A root Cargo.toml makes a Rust profile.
  it("sets a Rust profile from a root Cargo.toml and its toolchain file", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/engine");
    defaultBranch({
      "package.json": JSON.stringify({
        scripts: { prepare: "lefthook install" },
      }),
      "Cargo.toml": '[package]\nname = "engine"\n',
      "Cargo.lock": "version = 4\n",
      "rust-toolchain.toml":
        '[toolchain]\nchannel = "1.99.1"\nprofile = "minimal"\ncomponents = ["rustfmt", "clippy"]\n',
    });

    await enrolledNotice("acme/engine", [UNREAD.node, UNREAD.manager]);

    expect(savedRow()).toEqual({
      repo: "acme/engine",
      rustToolchain: "1.99.1",
      installCommand: "cargo fetch --locked",
      testCommand: "cargo test --locked <filter>",
    });
    expect(mocks.githubRead.mock.calls.map(([path]) => path)).toEqual(
      [
        ".nvmrc",
        "package.json",
        "Cargo.toml",
        "Cargo.lock",
        "rust-toolchain.toml",
        "rust-toolchain",
      ].map((file) => `/repos/acme/engine/contents/${file}`),
    );
  });

  it("installs the Node packages first and keeps the Node test command in a repository with both", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    for (const [packageManager, install] of [
      [
        "pnpm@11.24.0",
        "pnpm install --frozen-lockfile && cargo fetch --locked",
      ],
      ["npm@10.9.0", "npm ci && cargo fetch --locked"],
    ]) {
      inserts.length = 0;
      defaultBranch({
        ".nvmrc": "24.18.0",
        "package.json": JSON.stringify({
          packageManager,
          scripts: { test: "vitest run tests/*.test.ts" },
        }),
        "Cargo.toml": "[workspace]\n",
        "Cargo.lock": "version = 4\n",
        "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n',
      });

      await enrolledNotice("acme/web", []);

      expect(savedRow()).toMatchObject({
        installCommand: install,
        testCommand: `${packageManager.startsWith("npm@") ? "npm exec --" : "pnpm exec"} vitest run <file>`,
      });
    }
  });

  // F2 on PR #74: the Node test needs its packages, so a missing
  // packageManager field installs them with the profile's default, pnpm.
  it("installs the Node packages before cargo when package.json gives a test command and no package manager", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({
      "package.json": JSON.stringify({
        scripts: { test: "node --test tests/*.test.js" },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "Cargo.toml": "[package]\n",
      "Cargo.lock": "version = 4\n",
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n',
    });

    await enrolledNotice("acme/web", [UNREAD.node, UNREAD.manager]);

    expect(savedRow()).toMatchObject({
      installCommand: "pnpm install --frozen-lockfile && cargo fetch --locked",
      testCommand: "node --test <file>",
    });
  });

  it("leaves out --locked without a Cargo.lock and takes the default toolchain without an exact channel", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/lib");
    defaultBranch({
      "Cargo.toml": "[package]\n",
      "rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
    });

    await enrolledNotice("acme/lib", [
      UNREAD.node,
      UNREAD.manager,
      "the Rust toolchain (rust-toolchain.toml)",
    ]);

    expect(savedRow()).toEqual({
      repo: "acme/lib",
      rustToolchain: DEFAULT_RUST_TOOLCHAIN,
      installCommand: "cargo fetch",
      testCommand: "cargo test <filter>",
    });
  });

  // Only GitHub's 404 means a missing file. Any other failure could hide a
  // Cargo.toml, a Cargo.lock, or the toolchain file that rustup reads first.
  it.each(["Cargo.toml", "Cargo.lock", "rust-toolchain", ".nvmrc"])(
    "enrolls nothing when GitHub fails to read %s",
    async (file) => {
      database();
      mocks.installedRepo.mockResolvedValue("acme/engine");
      defaultBranch(
        {
          "Cargo.toml": "[package]\n",
          "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n',
        },
        { [file]: 503 },
      );

      await expect(enroll("acme/engine")).rejects.toThrow(
        "error=Could not read the default branch of acme/engine. Try again.",
      );
      expect(inserts).toEqual([]);
    },
  );

  // rustup reads the older file first, and that file can hold only a channel.
  it("takes the channel of a rust-toolchain file before rust-toolchain.toml", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/lib");
    defaultBranch({
      "Cargo.toml": "[package]\n",
      "rust-toolchain": "nightly-2026-11-01\n",
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.99.1"\n',
    });

    await enrolledNotice("acme/lib", [UNREAD.node, UNREAD.manager]);

    expect(savedRow().rustToolchain).toBe("nightly-2026-11-01");
  });

  it("keeps each default and names each value when the branch has no files", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/sre-agent");

    await enrolledNotice("acme/sre-agent", [
      UNREAD.node,
      UNREAD.manager,
      UNREAD.test,
    ]);

    expect(savedRow()).toEqual({ repo: "acme/sre-agent" });
  });

  it("keeps the default of each value that the Settings form refuses", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({
      ".nvmrc": "lts/*\n",
      "package.json": JSON.stringify({
        packageManager: "yarn@4.5.0",
        scripts: {
          test: `node --test ${"--experimental-x ".repeat(20)}'tests/*.test.js'`,
        },
      }),
    });

    await enrolledNotice("acme/web", [
      UNREAD.node,
      UNREAD.manager,
      UNREAD.test,
    ]);

    expect(savedRow()).toEqual({ repo: "acme/web" });
  });

  it("reads the other file when package.json is not valid JSON", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({ ".nvmrc": "24.18.0", "package.json": "{" });

    await enrolledNotice("acme/web", [UNREAD.manager, UNREAD.test]);

    expect(savedRow()).toEqual({
      repo: "acme/web",
      nodeVersion: "24.18.0",
    });
  });

  it.each([
    ["vitest run tests/*.test.ts", "pnpm exec vitest run <file>"],
    ['jest "src/**/*.spec.{ts,tsx}"', "pnpm exec jest <file>"],
    ["npx vitest run 'tests/*.test.ts'", "npx vitest run <file>"],
    ["pnpm exec jest 'tests/*.test.js'", "pnpm exec jest <file>"],
    ["node --test tests/*.test.js", "node --test <file>"],
    [
      "node --test 'tests/*.test.js' --experimental-default-type=module",
      "node --test <file> --experimental-default-type=module",
    ],
    ["tsx --test 'tests/*.test.ts'", "pnpm exec tsx --test <file>"],
    [
      "node --test --experimental-test-isolation none 'tests/*.test.js'",
      "node --test --experimental-test-isolation none <file>",
    ],
    [
      "node --test --experimental-loader ./tests/loader.mjs 'tests/*.test.js'",
      "node --test --experimental-loader ./tests/loader.mjs <file>",
    ],
    [
      "node --test --experimental-specifier-resolution node 'tests/*.test.cjs'",
      "node --test --experimental-specifier-resolution node <file>",
    ],
    [
      "node --test --experimental-specifier_resolution node 'tests/*.test.cjs'",
      "node --test --experimental-specifier_resolution node <file>",
    ],
    [
      "node --test --experimental_test_isolation none 'tests/*.test.js'",
      "node --test --experimental_test_isolation none <file>",
    ],
  ])(
    "turns the test script %s into one file's command",
    async (test, command) => {
      database();
      mocks.installedRepo.mockResolvedValue("acme/web");
      defaultBranch({ "package.json": JSON.stringify({ scripts: { test } }) });

      await enrolledNotice("acme/web", [UNREAD.node, UNREAD.manager]);

      expect(savedRow().testCommand).toBe(command);
    },
  );

  it("runs a local test runner through npm when the repository uses npm", async () => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({
      "package.json": JSON.stringify({
        packageManager: "npm@10.9.0",
        scripts: { test: "jest 'tests/*.test.js'" },
      }),
    });

    await enrolledNotice("acme/web", [UNREAD.node]);

    expect(savedRow().testCommand).toBe("npm exec -- jest <file>");
  });

  it.each([
    ["no glob", "vitest run"],
    [
      "a glob that an experimental option takes",
      "node --test --experimental-loader ./tests/loaders/*.js",
    ],
    [
      "a Node config file",
      "node --test --experimental-config-file node.config.json 'a/*.test.cjs'",
    ],
    [
      "a Node config file with its value in the option",
      "node --test --experimental-config-file=node.config.json 'a/*.test.cjs'",
    ],
    [
      "the default Node config file",
      "node --test --experimental-default-config-file 'a/*.test.cjs'",
    ],
    [
      "a Node config file with underscores",
      "node --test --experimental_config_file node.config.json 'a/*.test.cjs'",
    ],
    [
      "an option that replaces the test run",
      "node --test --experimental-sea-config sea.json 'a/*.test.cjs'",
    ],
    [
      "that option with an underscore",
      "node --test --experimental-sea_config sea.json 'a/*.test.cjs'",
    ],
    ["an excluded path", "vitest run --exclude '.eve/**'"],
    ["a glob that an option takes", "jest --testMatch '**/*.test.js'"],
    ["a quoted option's glob", "vitest run '--exclude' 'e2e/**/*.test.ts'"],
    ["two globs", "mocha 'a/*.test.js' 'b/*.test.js'"],
    ["a second selection", "mocha 'tests/*.test.js' 'test/integration/*'"],
    ["a selected file", "mocha 'tests/*.test.js' tests/setup.js"],
    [
      "a selected file after a flag",
      "vitest --run tests/runtime.test.ts tests/enroll*.test.ts",
    ],
    ["a name filter", "vitest run enroll 'tests/*.test.ts'"],
    [
      "a name filter option",
      "vitest run --testNamePattern run tests/*.test.ts",
    ],
    ["a change-only flag", "vitest run tests/*.test.ts --changed"],
    ["a flag that selects no tests", "vitest run --coverage tests/*.test.ts"],
    ["a word that another runner selects", "jest run 'tests/*.test.js'"],
    [
      "an option before the runner's glob",
      "node --import tsx --test 'a/*.test.ts'",
    ],
    ["an option's value", "vitest run --reporter dot 'tests/*.test.ts'"],
    [
      "an excluded path and a glob",
      "vitest run --exclude '.eve/**' 'a/*.test.ts'",
    ],
    ["an option with a value", "vitest run --shard=1/2 'tests/*.test.ts'"],
    [
      "a quoted argument with spaces",
      "vitest run --testNamePattern 'foo  bar' 'tests/**/*.test.ts'",
    ],
    ["an environment variable", "CI=1 vitest run 'tests/*.test.ts'"],
    ["a chain of commands", "tsc && node --test 'dist/*.test.js'"],
  ])("leaves the test command empty for %s", async (_name, test) => {
    database();
    mocks.installedRepo.mockResolvedValue("acme/web");
    defaultBranch({ "package.json": JSON.stringify({ scripts: { test } }) });

    await enrolledNotice("acme/web", [
      UNREAD.node,
      UNREAD.manager,
      UNREAD.test,
    ]);

    expect(savedRow()).toEqual({ repo: "acme/web" });
  });

  it("refuses a name that is not owner/name before it asks GitHub", async () => {
    await expect(enroll("shop")).rejects.toThrow(
      "error=Enter the repository as owner/name",
    );
    expect(mocks.installedRepo).not.toHaveBeenCalled();
  });

  it("keeps the settings of a repository that is already enrolled", async () => {
    database(["acme/shop"]);
    mocks.installedRepo.mockResolvedValue("acme/shop");

    await expect(enroll("acme/shop")).rejects.toThrow(
      "notice=acme/shop is already enrolled.",
    );
    expect(inserts.map((i) => i.table)).toEqual([repoSettings]);
  });
});
