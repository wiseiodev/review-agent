import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const MAX_UPLOAD_BYTES = 3_000_000;
export function matchesReview(snapshot, review) {
  return (
    !!snapshot &&
    snapshot.treeSha === review.treeSha &&
    snapshot.baseSha === review.baseSha &&
    snapshot.mode === review.mode &&
    snapshot.instructions === review.instructions &&
    review.configurationMatches === true
  );
}
export function repository(remote) {
  const match =
    /^(?:git@github\.com:|https:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      remote,
    );
  if (!match)
    throw new Error(
      "AIR requires an origin on github.com without embedded credentials.",
    );
  return match[1].toLowerCase();
}

export function sensitive(path) {
  return (
    /(^|\/)(?:\.git|node_modules|\.next|\.eve)(\/|$)/i.test(path) ||
    (/(^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|credentials(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i.test(
      path,
    ) &&
      !/\.env\.(?:example|sample|template)$/.test(path))
  );
}

/** @param {{cwd?: string, base?: string, mode?: 'working'|'committed'|'staged', instructions?: string}} [options] */
export function capture({
  cwd = process.cwd(),
  base,
  mode = "working",
  instructions = "",
} = {}) {
  const filterOptions = [];
  const git = (args, options = {}) =>
    execFileSync(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        ...filterOptions,
        ...args,
      ],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: MAX_UPLOAD_BYTES * 2,
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        ...options,
      },
    );
  // Git diff can also invoke clean filters. Disable them before inspecting
  // files.
  try {
    const keys = git([
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process|required)$",
    ])
      .split("\0")
      .filter(Boolean);
    for (const key of keys)
      filterOptions.push(
        "-c",
        `${key}=${key.endsWith(".required") ? "false" : ""}`,
      );
  } catch (error) {
    if (error.status !== 1) throw error;
  }
  const root = git(["rev-parse", "--show-toplevel"]).trim();
  cwd = root;
  const repo = repository(git(["remote", "get-url", "origin"]).trim());
  const branch = git(["symbolic-ref", "--short", "HEAD"]).trim();
  const headSha = git(["rev-parse", "HEAD"]).trim();
  if (mode === "staged" && base)
    throw new Error(
      "--staged compares the index with HEAD and cannot use --base.",
    );
  const selectedBase =
    mode === "staged"
      ? "HEAD"
      : (base ?? git(["symbolic-ref", "refs/remotes/origin/HEAD"]).trim());
  const baseSha = git(["merge-base", "--", selectedBase, headSha]).trim();
  const temporary = mkdtempSync(join(tmpdir(), "air-index-"));
  const indexEnv = { ...process.env, GIT_INDEX_FILE: join(temporary, "index") };
  const indexed = (args, options = {}) =>
    git(args, { env: indexEnv, ...options });
  try {
    const indexPath = resolve(
      root,
      git(["rev-parse", "--git-path", "index"]).trim(),
    );
    const originalIndexBytes = readFileSync(indexPath);
    const originalIndex = git(["ls-files", "--stage", "-z"]);
    const indexModes = new Map(
      originalIndex.split("\0").flatMap((entry) => {
        const match = /^(\d{6}) [0-9a-f]+ 0\t([\s\S]*)$/.exec(entry);
        return match ? [[match[2], match[1]]] : [];
      }),
    );
    // An empty Git directory that shares the object store reads only the
    // checkout's or the tree's .gitattributes files, not .git/info/attributes,
    // core.attributesFile, or an init template.
    const attributeDir = join(temporary, "attributes.git");
    git([
      "init",
      "-q",
      "--bare",
      "--template=",
      `--object-format=${git(["rev-parse", "--show-object-format"]).trim()}`,
      attributeDir,
    ]);
    const attributeEnv = {
      ...process.env,
      GIT_CONFIG_COUNT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_DIR: attributeDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(
        root,
        git(["rev-parse", "--git-path", "objects"]).trim(),
      ),
      GIT_INDEX_FILE: join(temporary, "attributes"),
    };
    if (mode === "staged") {
      copyFileSync(indexPath, indexEnv.GIT_INDEX_FILE);
    } else indexed(["read-tree", headSha]);
    if (mode === "working") {
      if (
        git(["ls-files", "-v", "-z"])
          .split("\0")
          .some((entry) => /^[a-zS] /.test(entry))
      )
        throw new Error(
          "Working capture cannot verify assume-unchanged or skip-worktree files. Clear those flags or use --staged or --committed.",
        );
      const fileMode =
        git([
          "config",
          "--type=bool",
          "--default=true",
          "--get",
          "core.filemode",
        ]).trim() === "true";
      const workingPaths = () =>
        [
          ...new Set(
            (
              git([
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--name-only",
                "-z",
                headSha,
                "--",
              ]) + git(["ls-files", "-z", "--others", "--exclude-standard"])
            )
              .split("\0")
              .filter(Boolean),
          ),
        ].sort();
      const paths = workingPaths();
      const selectedPaths = new Set([
        ...originalIndex
          .split("\0")
          .filter(Boolean)
          .map((entry) => entry.slice(entry.indexOf("\t") + 1)),
        ...git(["ls-files", "-z", "--others", "--exclude-standard"])
          .split("\0")
          .filter(Boolean),
      ]);
      const captured = new Map();
      for (const path of paths)
        indexed(["update-index", "--force-remove", "--", path]);
      for (const path of paths) {
        if (
          [...path].some(
            (character) =>
              character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error(
            "A changed path contains unsupported control characters.",
          );
        if (!selectedPaths.has(path)) {
          indexed(["update-index", "--force-remove", "--", path]);
          continue;
        }
        const parts = path.split("/");
        for (let i = 1; i < parts.length; i++) {
          try {
            if (lstatSync(join(root, ...parts.slice(0, i))).isSymbolicLink())
              throw new Error(`A changed path has a symlink parent: ${path}`);
          } catch (error) {
            if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
            break;
          }
        }
        let stat;
        try {
          stat = lstatSync(join(root, path));
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
          captured.set(path, null);
          indexed(["update-index", "--force-remove", "--", path]);
          continue;
        }
        if (
          stat.isDirectory() &&
          originalIndex
            .split("\0")
            .some(
              (entry) =>
                entry.slice(entry.indexOf("\t") + 1) === path &&
                ["100644", "100755"].includes(entry.slice(0, 6)),
            )
        ) {
          captured.set(path, null);
          continue;
        }
        if (!stat.isFile())
          throw new Error(
            `Unsupported changed workspace entry: ${path}. Use --committed for repositories containing symlinks or submodules.`,
          );
        if (
          stat.size > MAX_UPLOAD_BYTES &&
          !["set", "true"].includes(
            git(
              [
                "-c",
                "core.attributesFile=/dev/null",
                "check-attr",
                "-z",
                "linguist-generated",
                "--",
                path,
              ],
              { env: { ...attributeEnv, GIT_WORK_TREE: root } },
            ).split("\0")[2],
          )
        )
          throw new Error(`Changed file exceeds the upload limit: ${path}`);
        const filter = git(["check-attr", "-z", "filter", "--", path]).split(
          "\0",
        )[2];
        if (filter && !["unspecified", "unset"].includes(filter))
          throw new Error(
            `Working capture cannot run an external clean filter for ${path}. Use --staged or --committed.`,
          );
        // Git's built-in conversions preserve the eventual commit's content.
        const data = readFileSync(join(root, path));
        captured.set(path, data);
        const blob = git(["hash-object", "-w", "--path", path, "--stdin"], {
          input: data,
        }).trim();
        indexed([
          "update-index",
          "--add",
          "--cacheinfo",
          fileMode
            ? stat.mode & 0o100
              ? "100755"
              : "100644"
            : indexModes.get(path) === "100755"
              ? "100755"
              : "100644",
          blob,
          path,
        ]);
      }
      if (JSON.stringify(paths) !== JSON.stringify(workingPaths()))
        throw new Error("Files changed during capture. Run the review again.");
      for (const [path, data] of captured) {
        let current = null;
        try {
          const stat = lstatSync(join(root, path));
          if (data === null && stat.isDirectory()) continue;
          if (!stat.isFile())
            throw new Error(
              `A changed file became a symlink or directory: ${path}`,
            );
          current = readFileSync(join(root, path));
        } catch (error) {
          if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error;
        }
        if (
          data === null
            ? current !== null
            : current === null || !data.equals(current)
        )
          throw new Error(
            "Files changed during capture. Run the review again.",
          );
      }
    }
    const treeSha = indexed(["write-tree"]).trim();
    const manifest = (from, to) => {
      const changed = git([
        "diff-tree",
        "--no-commit-id",
        "--no-renames",
        "--name-only",
        "-r",
        "-z",
        from,
        to,
      ])
        .split("\0")
        .filter(Boolean);
      const withheld = changed.filter(sensitive);
      if (withheld.length)
        throw new Error(
          `Review stopped before upload. Sensitive or generated paths: ${withheld.join(", ")}`,
        );
      const entries = git(["ls-tree", "-r", "-z", to])
        .split("\0")
        .filter(Boolean);
      const tree = new Map(
        entries.map((entry) => {
          const at = entry.indexOf("\t");
          const metadata = entry.slice(0, at);
          const path = entry.slice(at + 1);
          const [mode, type, hash] = metadata.split(" ");
          return [path, { mode, type, hash }];
        }),
      );
      // The private index holds the tree, so --cached reads its .gitattributes
      // files. The sandbox checks the same attribute again.
      git(["read-tree", to], { env: attributeEnv });
      const attributes = changed.length
        ? git(
            [
              "-c",
              "core.attributesFile=/dev/null",
              "check-attr",
              "--cached",
              "-z",
              "--stdin",
              "linguist-generated",
            ],
            { env: attributeEnv, input: changed.join("\0") },
          ).split("\0")
        : [];
      const marked = new Set();
      for (let i = 0; i + 2 < attributes.length; i += 3)
        if (["set", "true"].includes(attributes[i + 2]))
          marked.add(attributes[i]);
      const files = [];
      const generated = [];
      for (const path of changed) {
        const entry = tree.get(path);
        if (!entry) {
          files.push({ path, mode: "0", content: null });
          continue;
        }
        if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode))
          throw new Error(`Unsupported changed file: ${path}`);
        if (marked.has(path) && !/(^|\/)\.gitattributes$/.test(path)) {
          generated.push({ path, mode: entry.mode, hash: entry.hash });
          continue;
        }
        const bytes = git(["cat-file", "blob", entry.hash], {
          encoding: "buffer",
        });
        files.push({
          path,
          mode: entry.mode,
          content: bytes.toString("base64"),
        });
      }
      return { files, ...(generated.length ? { generated } : {}) };
    };
    const { files, generated } = manifest(baseSha, treeSha);
    if (!files.length)
      throw new Error(
        generated
          ? "Only generated files changed. There are no changes to review."
          : "There are no changes to review.",
      );
    let remoteBase;
    try {
      remoteBase = git(["symbolic-ref", "refs/remotes/origin/HEAD"]).trim();
    } catch {
      remoteBase = git([
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes/origin",
      ])
        .trim()
        .split("\n")[0];
    }
    if (!remoteBase)
      throw new Error(
        "Fetch an origin branch before capturing a local comparison base.",
      );
    const anchorSha = git(["merge-base", "--", remoteBase, baseSha]).trim();
    const baseSnapshot =
      anchorSha === baseSha
        ? undefined
        : {
            anchorSha,
            treeSha: git(["rev-parse", `${baseSha}^{tree}`]).trim(),
            commit: git(["cat-file", "commit", baseSha], {
              encoding: "buffer",
            }).toString("base64"),
            ...manifest(anchorSha, baseSha),
          };
    const snapshot = {
      repo,
      branch,
      baseSha,
      headSha,
      treeSha,
      mode,
      instructions,
      files,
      ...(generated ? { generated } : {}),
      ...(baseSnapshot ? { baseSnapshot } : {}),
    };
    if (
      headSha !== git(["rev-parse", "HEAD"]).trim() ||
      !originalIndexBytes.equals(readFileSync(indexPath))
    )
      throw new Error(
        "HEAD or the index changed during capture. Run the review again.",
      );
    if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_UPLOAD_BYTES - 1000)
      throw new Error("The snapshot exceeds the 3 MB upload limit.");
    return snapshot;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}
