import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { notReviewed, snapshotSchema } from "../agent/lib/cli-snapshot";
import {
  generatedPlaceholder,
  snapshotScript,
} from "../agent/tools/checkout_snapshot";
import { capture } from "../cli/snapshot.mjs";

const directories: string[] = [];
function reconstruct(input: unknown, origin: string) {
  const snapshot = snapshotSchema.parse(input);
  const cwd = mkdtempSync(join(tmpdir(), "air sandbox "));
  directories.push(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git(
    "fetch",
    "-q",
    "--depth",
    "1",
    `file://${origin}`,
    snapshot.baseSnapshot?.anchorSha ?? snapshot.baseSha,
  );
  if (snapshot.baseSnapshot)
    expect(() => git("cat-file", "-e", snapshot.baseSha)).toThrow();
  const manifest = join(cwd, "snapshot.json");
  writeFileSync(manifest, JSON.stringify(snapshot));
  execFileSync("python3", [
    "-c",
    snapshotScript
      .replaceAll("/workspace", cwd)
      .replaceAll("/tmp/air-snapshot.json", manifest),
  ]);
  return { cwd, git };
}
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "air cli test "));
  directories.push(cwd);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", "git@github.com:acme/review-agent.git");
  writeFileSync(join(cwd, "one.txt"), "original\n");
  mkdirSync(join(cwd, "remove"));
  writeFileSync(join(cwd, "remove", "two.txt"), "remove me\n");
  git("add", ".");
  git("commit", "-qm", "base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "-qc", "feature");
  return { cwd, git };
}
afterEach(() => {
  for (const path of directories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe("AIR snapshots", () => {
  it.each([
    ".npmrc",
    ".netrc",
    ".pypirc",
    ".pgpass",
    ".my.cnf",
    ".git-credentials",
  ])(
    "rejects credential configuration %s on capture and server admission",
    (path) => {
      const { cwd, git } = fixture();
      writeFileSync(join(cwd, "one.txt"), "safe edit\n");
      const clean = snapshotSchema.parse(capture({ cwd }));
      writeFileSync(join(cwd, path), "synthetic-secret-only\n");
      git("add", "-N", "-f", path);
      expect(() => capture({ cwd })).toThrow(/credential|sensitive/i);
      expect(
        snapshotSchema.safeParse({
          ...clean,
          files: [
            ...clean.files,
            {
              path,
              mode: "100644",
              content: Buffer.from("synthetic-secret-only").toString("base64"),
            },
          ],
        }).success,
      ).toBe(false);
    },
  );

  it.each([
    { tracked: true, fileMode: false, permissions: 0o755 },
    { tracked: false, fileMode: false, permissions: 0o755 },
    { tracked: true, fileMode: true, permissions: 0o654 },
  ])(
    "uses Git's effective modes for $tracked tracked, filemode=$fileMode, permissions=$permissions",
    ({ tracked, fileMode, permissions }) => {
      const { cwd, git } = fixture();
      git("config", "core.filemode", String(fileMode));
      const path = tracked ? "one.txt" : "added.txt";
      writeFileSync(join(cwd, path), "changed\n");
      chmodSync(join(cwd, path), permissions);
      const snapshot = capture({ cwd });
      git("add", "--all");
      expect(snapshot.treeSha).toBe(git("write-tree"));
    },
  );

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "stops working capture when %s can hide edits",
    (flag) => {
      const { cwd, git } = fixture();
      git("update-index", flag, "one.txt");
      writeFileSync(join(cwd, "one.txt"), "hidden edit\n");
      expect(() => capture({ cwd })).toThrow(/assume-unchanged|skip-worktree/);
    },
  );

  it("keeps an explicitly staged executable mode when Git ignores filesystem modes", () => {
    const { cwd, git } = fixture();
    git("config", "core.filemode", "false");
    git("update-index", "--chmod=+x", "one.txt");
    writeFileSync(join(cwd, "one.txt"), "changed\n");
    chmodSync(join(cwd, "one.txt"), 0o644);
    const snapshot = capture({ cwd });
    git("add", "--all");
    expect(snapshot.treeSha).toBe(git("write-tree"));
  });

  it("reconstructs a staged comparison against unpublished HEAD from the remote ancestor only", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, "one.txt"), "unpublished commit\n");
    git("add", "one.txt");
    git("commit", "-qm", "unpublished");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "one.txt"), "staged change\n");
    git("add", "one.txt");
    const snapshot = snapshotSchema.parse(capture({ cwd, mode: "staged" }));
    const sandbox = reconstruct(snapshot, cwd);
    expect(sandbox.git("rev-parse", "HEAD^")).toBe(base);
    expect(sandbox.git("rev-parse", "HEAD^{tree}")).toBe(snapshot.treeSha);
    expect(sandbox.git("diff", `${base}...HEAD`, "--", "one.txt")).toContain(
      "+staged change",
    );
    expect(snapshot.files).toHaveLength(1);
  });

  it("uses built-in Git content conversion and refuses external clean filters without running them", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, ".gitattributes"), "*.txt text eol=crlf\n");
    writeFileSync(join(cwd, "one.txt"), "converted\r\n");
    const snapshot = capture({ cwd });
    git("add", "-A");
    expect(snapshot.treeSha).toBe(git("write-tree"));
    expect(
      Buffer.from(
        snapshot.files.find((f) => f.path === "one.txt")?.content ?? "",
        "base64",
      ).toString(),
    ).toBe("converted\n");
    git("commit", "-qm", "conversion");
    git("config", "filter.danger.clean", "touch filter-ran; cat");
    writeFileSync(join(cwd, ".gitattributes"), "*.txt filter=danger\n");
    writeFileSync(join(cwd, "one.txt"), "new\n");
    expect(() => capture({ cwd })).toThrow("external clean filter");
    expect(() => readFileSync(join(cwd, "filter-ran"))).toThrow();
  });

  it.each(["working", "committed"] as const)(
    "reconstructs file and directory replacements in %s mode",
    (mode) => {
      const { cwd, git } = fixture();
      rmSync(join(cwd, "remove"), { recursive: true });
      writeFileSync(join(cwd, "remove"), "now a file\n");
      rmSync(join(cwd, "one.txt"));
      mkdirSync(join(cwd, "one.txt"));
      writeFileSync(join(cwd, "one.txt", "child"), "now a directory\n");
      if (mode === "committed") {
        git("add", "-A");
        git("commit", "-qm", "replace paths");
      }
      const snapshot = capture({ cwd, mode });
      const sandbox = reconstruct(snapshot, cwd);
      expect(sandbox.git("rev-parse", "HEAD^{tree}")).toBe(snapshot.treeSha);
      expect(readFileSync(join(sandbox.cwd, "remove"), "utf8")).toBe(
        "now a file\n",
      );
      expect(readFileSync(join(sandbox.cwd, "one.txt", "child"), "utf8")).toBe(
        "now a directory\n",
      );
    },
  );

  it("uses Git index semantics for intent-to-add files and split indexes", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, "one.txt"), "staged\n");
    git("add", "one.txt");
    writeFileSync(join(cwd, "not staged.txt"), "unstaged new file\n");
    git("add", "-N", "not staged.txt");
    git("update-index", "--split-index");
    const snapshot = capture({ cwd, mode: "staged" });
    expect(snapshot.files.map((file) => file.path)).toEqual(["one.txt"]);
  });

  it("captures case-only renames as a deletion and addition", () => {
    const { cwd, git } = fixture();
    git("mv", "one.txt", "ONE.txt");
    const snapshot = capture({ cwd });
    expect(snapshot.treeSha).toBe(git("write-tree"));
    expect(
      snapshot.files.find((file) => file.path === "one.txt")?.content,
    ).toBeNull();
  });

  it("uses the worktree index without changing the main checkout index", () => {
    const { cwd, git } = fixture();
    const worktree = mkdtempSync(join(tmpdir(), "air worktree "));
    directories.push(worktree);
    git("worktree", "add", "-q", "-b", "other-feature", worktree, "HEAD");
    writeFileSync(join(worktree, "one.txt"), "worktree edit\n");
    git("-C", worktree, "add", "one.txt");
    const original = readFileSync(join(cwd, ".git/index"));
    const snapshot = capture({ cwd: worktree, mode: "staged" });
    expect(snapshot.branch).toBe("other-feature");
    expect(
      Buffer.from(snapshot.files[0].content ?? "", "base64").toString(),
    ).toBe("worktree edit\n");
    expect(readFileSync(join(cwd, ".git/index"))).toEqual(original);
  });
  it("captures local commits, staged edits, unstaged edits, new files, deletions and modes without staging or checkout", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, "committed.txt"), "committed\n");
    git("add", ".");
    git("commit", "-qm", "local work");
    writeFileSync(join(cwd, "one.txt"), "staged\n");
    git("add", "one.txt");
    writeFileSync(join(cwd, "one.txt"), "working\n");
    writeFileSync(join(cwd, "new file.sh"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(cwd, "new file.sh"), 0o755);
    rmSync(join(cwd, "remove"), { recursive: true });
    const before = readFileSync(join(cwd, ".git/index"));
    const status = git("status", "--porcelain=v1");
    const snapshot = snapshotSchema.parse(capture({ cwd }));
    expect(snapshot.files.map((file) => file.path)).toEqual([
      "committed.txt",
      "new file.sh",
      "one.txt",
      "remove/two.txt",
    ]);
    expect(
      Buffer.from(
        snapshot.files.find((file) => file.path === "one.txt")?.content ?? "",
        "base64",
      ).toString(),
    ).toBe("working\n");
    expect(
      snapshot.files.find((file) => file.path === "new file.sh")?.mode,
    ).toBe("100755");
    expect(
      snapshot.files.find((file) => file.path === "remove/two.txt")?.content,
    ).toBeNull();
    expect(readFileSync(join(cwd, ".git/index"))).toEqual(before);
    expect(git("status", "--porcelain=v1")).toBe(status);
    expect(git("branch", "--show-current")).toBe("feature");
    const committed = capture({ cwd, mode: "committed" });
    expect(committed.files.map((file) => file.path)).toEqual(["committed.txt"]);
    const staged = capture({ cwd, mode: "staged" });
    expect(staged.files.map((file) => file.path)).toEqual(["one.txt"]);
    expect(
      Buffer.from(staged.files[0].content ?? "", "base64").toString(),
    ).toBe("staged\n");
  });

  it("reconstructs the exact uploaded tree with real git and rejects a forged manifest", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, "one.txt"), "known local defect\n");
    writeFileSync(join(cwd, "new.txt"), "untracked\n");
    const snapshot = capture({ cwd });
    const manifest = join(cwd, "manifest.json");
    const script = snapshotScript
      .replaceAll("/workspace", cwd)
      .replaceAll("/tmp/air-snapshot.json", manifest);
    writeFileSync(manifest, JSON.stringify(snapshot));
    execFileSync("python3", ["-c", script]);
    expect(git("rev-parse", "HEAD^{tree}")).toBe(snapshot.treeSha);
    expect(readFileSync(join(cwd, "one.txt"), "utf8")).toBe(
      "known local defect\n",
    );
    writeFileSync(
      manifest,
      JSON.stringify({
        ...snapshot,
        files: [
          ...snapshot.files,
          {
            path: "remove/two.txt",
            mode: "100644",
            content: Buffer.from("remove me\n").toString("base64"),
          },
        ],
      }),
    );
    expect(() =>
      execFileSync("python3", ["-c", script], { stdio: "pipe" }),
    ).toThrow();
    writeFileSync(
      manifest,
      JSON.stringify({ ...snapshot, treeSha: "0".repeat(40) }),
    );
    expect(() =>
      execFileSync("python3", ["-c", script], { stdio: "pipe" }),
    ).toThrow();
  });

  it.each(["working", "committed"] as const)(
    "sends linguist-generated files as blob hashes in %s mode and rebuilds the same tree",
    (mode) => {
      const { cwd, git } = fixture();
      writeFileSync(
        join(cwd, ".gitattributes"),
        "*.snap linguist-generated\nkept.snap -linguist-generated\n.gitattributes linguist-generated\n",
      );
      writeFileSync(join(cwd, "base.snap"), "unpublished generated base\n");
      git("add", "-A");
      git("commit", "-qm", "unpublished base");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(cwd, "one.txt"), "reviewed\n");
      writeFileSync(join(cwd, "head.snap"), "generated head\n");
      writeFileSync(join(cwd, "kept.snap"), "not generated\n");
      writeFileSync(
        join(cwd, ".git/info/attributes"),
        "head.snap -linguist-generated\none.txt linguist-generated\n",
      );
      if (mode === "committed") {
        git("add", "-A");
        git("commit", "-qm", "head");
      }
      const snapshot = snapshotSchema.parse(capture({ cwd, mode, base }));
      expect(snapshot.files.map((file) => file.path)).toEqual([
        "kept.snap",
        "one.txt",
      ]);
      expect(snapshot.generated).toEqual([
        {
          path: "head.snap",
          mode: "100644",
          hash: git("hash-object", "head.snap"),
        },
      ]);
      expect(
        snapshot.baseSnapshot?.generated?.map((file) => file.path),
      ).toEqual(["base.snap"]);
      expect(snapshot.baseSnapshot?.files.map((file) => file.path)).toEqual([
        ".gitattributes",
      ]);
      for (const text of ["generated head\n", "unpublished generated base\n"])
        expect(JSON.stringify(snapshot)).not.toContain(
          Buffer.from(text).toString("base64"),
        );

      const sandbox = reconstruct(snapshot, cwd);
      expect(sandbox.git("rev-parse", "HEAD^{tree}")).toBe(snapshot.treeSha);
      expect(sandbox.git("rev-parse", "HEAD^")).toBe(base);
      for (const path of ["head.snap", "base.snap"])
        expect(readFileSync(join(sandbox.cwd, path), "utf8")).toBe(
          generatedPlaceholder,
        );
      expect(sandbox.git("status", "--porcelain", "-uno")).toBe("");
      expect(sandbox.git("diff", `${base}...HEAD`, "--", "one.txt")).toContain(
        "+reviewed",
      );

      const forged = {
        ...snapshot,
        generated: [{ ...snapshot.generated?.[0], hash: "1".repeat(40) }],
      };
      expect(() => reconstruct(forged, cwd)).toThrow(/tree does not match/);
      expect(
        snapshotSchema.safeParse({
          ...snapshot,
          generated: [{ ...snapshot.generated?.[0], path: "one.txt" }],
        }).success,
      ).toBe(false);
    },
  );

  it("keeps real content when a reviewed file has a generated base file's bytes", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, ".gitattributes"), "*.snap linguist-generated\n");
    writeFileSync(join(cwd, "base.snap"), "same bytes\n");
    git("add", "-A");
    git("commit", "-qm", "unpublished base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(cwd, "copy.txt"), "same bytes\n");
    const snapshot = snapshotSchema.parse(capture({ cwd, base }));
    expect(snapshot.baseSnapshot?.generated?.map((f) => f.path)).toEqual([
      "base.snap",
    ]);
    const sandbox = reconstruct(snapshot, cwd);
    expect(readFileSync(join(sandbox.cwd, "copy.txt"), "utf8")).toBe(
      "same bytes\n",
    );
    expect(sandbox.git("status", "--porcelain", "-uno")).toBe("");
  });

  it("refuses a file that the tree does not mark generated and admits a large generated file", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, ".gitattributes"), "*.snap linguist-generated\n");
    git("add", "-A");
    git("commit", "-qm", "attributes");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(cwd, "one.txt"), "source\n");
    writeFileSync(join(cwd, "two.txt"), "more source\n");
    writeFileSync(join(cwd, "big.snap"), "x".repeat(3_100_000));
    writeFileSync(
      join(cwd, ".git/info/attributes"),
      "big.snap -linguist-generated\n",
    );
    const snapshot = snapshotSchema.parse(capture({ cwd }));
    expect(snapshot.generated?.map((f) => f.path)).toEqual(["big.snap"]);
    expect(reconstruct(snapshot, cwd).git("rev-parse", "HEAD^{tree}")).toBe(
      snapshot.treeSha,
    );
    const forged = {
      ...snapshot,
      files: snapshot.files.filter((f) => f.path !== "one.txt"),
      generated: [
        ...(snapshot.generated ?? []),
        {
          path: "one.txt",
          mode: "100644",
          hash: git("hash-object", "one.txt"),
        },
      ],
    };
    expect(forged.files).toHaveLength(snapshot.files.length - 1);
    expect(() => reconstruct(forged, cwd)).toThrow(
      /not marked linguist-generated/,
    );
    writeFileSync(join(cwd, "big.txt"), "x".repeat(3_100_000));
    expect(() => capture({ cwd })).toThrow(
      "Changed file exceeds the upload limit: big.txt",
    );
  });

  it("ignores the user's init template and default object format when it classifies files", () => {
    const { cwd } = fixture();
    const template = mkdtempSync(join(tmpdir(), "air template "));
    directories.push(template);
    mkdirSync(join(template, "info"));
    writeFileSync(
      join(template, "info", "attributes"),
      "one.txt linguist-generated\n",
    );
    writeFileSync(join(cwd, "one.txt"), "source edit\n");
    const saved = { ...process.env };
    process.env.GIT_TEMPLATE_DIR = template;
    process.env.GIT_DEFAULT_HASH = "sha256";
    try {
      const snapshot = snapshotSchema.parse(capture({ cwd }));
      expect(snapshot.files.map((f) => f.path)).toEqual(["one.txt"]);
      expect(snapshot.generated).toBeUndefined();
    } finally {
      process.env.GIT_TEMPLATE_DIR = saved.GIT_TEMPLATE_DIR;
      process.env.GIT_DEFAULT_HASH = saved.GIT_DEFAULT_HASH;
      if (saved.GIT_TEMPLATE_DIR === undefined)
        delete process.env.GIT_TEMPLATE_DIR;
      if (saved.GIT_DEFAULT_HASH === undefined)
        delete process.env.GIT_DEFAULT_HASH;
    }
  });

  it.each([false, true])(
    "lists a deleted generated file as not reviewed only when its base content was left out (published base: %s)",
    (published) => {
      const { cwd, git } = fixture();
      writeFileSync(join(cwd, ".gitattributes"), "*.snap linguist-generated\n");
      writeFileSync(join(cwd, "generated.snap"), "real generated data\n");
      git("add", "-A");
      git("commit", "-qm", "generated base");
      if (published) git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("rm", "-q", "generated.snap");
      writeFileSync(join(cwd, "new.snap"), "new generated data\n");
      git("add", "new.snap");
      const snapshot = snapshotSchema.parse(capture({ cwd, mode: "staged" }));
      expect(notReviewed(snapshot)).toEqual(
        published ? ["new.snap"] : ["generated.snap", "new.snap"],
      );
      const diff = reconstruct(snapshot, cwd).git(
        "diff",
        "HEAD^",
        "HEAD",
        "--",
        "generated.snap",
      );
      expect(diff).toContain(
        published ? "-real generated data" : `-${generatedPlaceholder.trim()}`,
      );
    },
  );

  it("admits an upload from an older CLI without the generated field", () => {
    const { cwd } = fixture();
    writeFileSync(join(cwd, "one.txt"), "older client\n");
    const { generated, ...older } = capture({ cwd });
    expect(generated).toBeUndefined();
    const parsed = snapshotSchema.parse(older);
    expect(parsed.generated).toBeUndefined();
    expect(reconstruct(parsed, cwd).git("rev-parse", "HEAD^{tree}")).toBe(
      older.treeSha,
    );
  });

  it("stops when only generated files changed", () => {
    const { cwd, git } = fixture();
    writeFileSync(join(cwd, ".gitattributes"), "*.snap linguist-generated\n");
    git("add", "-A");
    git("commit", "-qm", "attributes");
    writeFileSync(join(cwd, "head.snap"), "generated\n");
    expect(() => capture({ cwd, base: "HEAD" })).toThrow(
      "Only generated files changed",
    );
  });

  it("withholds sensitive paths and rejects symlinks before any upload", () => {
    const { cwd } = fixture();
    writeFileSync(join(cwd, ".env.production"), "SECRET=synthetic-test\n");
    expect(() => capture({ cwd })).toThrow("Sensitive");
    rmSync(join(cwd, ".env.production"));
    symlinkSync("/etc/passwd", join(cwd, "new-link"));
    expect(() => capture({ cwd })).toThrow("Unsupported changed");
  });

  it("rejects traversal, inconsistent deletion entries and empty changes", () => {
    const { cwd } = fixture();
    expect(() => capture({ cwd })).toThrow("no changes");
    writeFileSync(join(cwd, "one.txt"), "changed");
    const snapshot = capture({ cwd });
    expect(
      snapshotSchema.safeParse({
        ...snapshot,
        files: [{ path: "../outside", mode: "100644", content: "YQ==" }],
      }).success,
    ).toBe(false);
    expect(
      snapshotSchema.safeParse({
        ...snapshot,
        files: [{ path: "one.txt", mode: "0", content: "YQ==" }],
      }).success,
    ).toBe(false);
    expect(() => capture({ cwd, mode: "staged", base: "main" })).toThrow(
      "cannot use --base",
    );
  });
});
