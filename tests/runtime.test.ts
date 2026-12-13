import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runtimeScript } from "../agent/sandbox";

// Runs the script in bash on a sandbox with the installed versions. The stubs
// keep each active version in a file. curl records the version it downloads,
// `sudo tar` makes that Node active with its bundled npm, and `sudo npm install
// -g` makes the package manager active. A `rustup` entry puts rustup on PATH
// with that active toolchain, or none when it is empty. The downloaded
// rustup-init logs its run, `sudo install` of the rustup wrapper puts rustup on
// PATH, and `rustup default` makes a toolchain active. The log shows each
// download and install that the script chose to run.
function run(
  installed: Record<string, string>,
  node: string,
  packageManager: string,
  env: Record<string, string> = {},
  rust: string | null = null,
) {
  const bin = mkdtempSync(join(tmpdir(), "runtime-"));
  const state = join(bin, "state");
  const log = join(bin, "log");
  mkdirSync(state);
  for (const [name, version] of Object.entries(installed)) {
    writeFileSync(join(state, name), name === "node" ? `v${version}` : version);
  }
  const stub = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/bash\nS=${state}\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  for (const name of ["node", "npm", "pnpm"]) {
    stub(name, `cat "$S/${name}" 2>/dev/null || exit 127`);
  }
  stub(
    "rustup-stub",
    `case "$1" in
  show) [ -s "$S/rustup" ] || exit 1; echo "$(cat "$S/rustup")-x86_64-unknown-linux-gnu (default)" ;;
  *) echo "rustup $*" >> ${log} ;;
esac
[ "$1" != default ] || [ -n "$BROKEN_RUST" ] || echo "$2" > "$S/rustup"`,
  );
  if ("rustup" in installed) {
    spawnSync("cp", [join(bin, "rustup-stub"), join(bin, "rustup")]);
  }
  stub("uname", `echo "\${UNAME_M:-x86_64}"`);
  // The build packages are installed unless NO_BUILD_TOOLS is set.
  stub("dpkg", `[ -z "$NO_BUILD_TOOLS" ]`);
  stub("sha256sum", `echo "sha256sum $(cat)" >> ${log}\n[ -z "$BAD_SUM" ]`);
  stub(
    "curl",
    `echo "curl $*" >> ${log}
[ -z "$FAIL_CURL" ] || exit 22
case "$*" in
  *rustup-init*) printf '#!/bin/bash\\necho "rustup-init $*" >> ${log}\\n' > "\${@: -1}" ;;
  *) echo "$*" | sed -E 's|.*/dist/v([0-9.]+)/.*|\\1|' > "$S/download" ;;
esac`,
  );
  stub(
    "sudo",
    `echo "sudo $*" >> ${log}
case "$2" in
  rm) rm -f "$S/npm" ;;
  tar) echo "v$(cat "$S/download")" > "$S/node"; echo bundled > "$S/npm" ;;
  npm) [ -n "$BROKEN" ] || echo "\${5#*@}" > "$S/\${5%@*}" ;;
  install) [ "\${@: -1}" != /usr/local/bin/rustup ] || { cp ${join(bin, "rustup-stub")} ${join(bin, "rustup")}; : > "$S/rustup"; } ;;
esac`,
  );
  writeFileSync(log, "");
  const result = spawnSync(
    "bash",
    [
      "-c",
      ["set -euo pipefail", ...runtimeScript(node, packageManager, rust)].join(
        "\n",
      ),
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...env, PATH: `${bin}:/usr/bin:/bin` },
    },
  );
  const calls = spawnSync("cat", [log], { encoding: "utf8" })
    .stdout.trim()
    .split("\n")
    .filter(Boolean);
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    stderr: result.stderr.trim(),
    calls,
  };
}

const NODE_INSTALL = [
  "sudo -n rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack",
  "sudo -n tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1",
];
const download = (node: string) =>
  new RegExp(
    `^curl -fsSL https://nodejs\\.org/dist/v${node}/node-v${node}-linux-(x64|arm64)\\.tar\\.xz -o /tmp/node\\.tar\\.xz$`,
  );

describe("runtimeScript", () => {
  const sandbox = { node: "24.22.1", pnpm: "11.18.0", npm: "11.6.0" };

  it("installs nothing when the sandbox has the profile's versions", () => {
    for (const pm of ["pnpm@11.18.0", "npm@11.6.0"]) {
      expect(run(sandbox, "24.22.1", pm)).toMatchObject({
        status: 0,
        stdout: `v24.22.1 ${pm}`,
        calls: [],
      });
    }
  });

  it("installs the profile's Node and pnpm when the sandbox has others", () => {
    const result = run(sandbox, "24.18.0", "pnpm@11.24.0");
    expect(result).toMatchObject({
      status: 0,
      stdout: "v24.18.0 pnpm@11.24.0",
    });
    expect(result.calls[0]).toMatch(download("24.18.0"));
    expect(result.calls.slice(1)).toEqual([
      ...NODE_INSTALL,
      "sudo -n npm install -g pnpm@11.24.0",
    ]);
  });

  // A new Node brings its own npm, so an npm profile installs its npm again.
  it("installs the profile's npm again after a Node update", () => {
    const result = run(sandbox, "24.18.0", "npm@11.6.0");
    expect(result).toMatchObject({ status: 0, stdout: "v24.18.0 npm@11.6.0" });
    expect(result.calls.slice(1)).toEqual([
      ...NODE_INSTALL,
      "sudo -n npm install -g npm@11.6.0",
    ]);
  });

  it("installs only the package manager when Node matches", () => {
    expect(run(sandbox, "24.22.1", "npm@11.16.0")).toMatchObject({
      status: 0,
      stdout: "v24.22.1 npm@11.16.0",
      calls: ["sudo -n npm install -g npm@11.16.0"],
    });
  });

  // The old npm stays until the new Node is downloaded.
  it("fails and keeps the old Node and npm when the download fails", () => {
    const result = run(sandbox, "24.18.0", "pnpm@11.18.0", { FAIL_CURL: "1" });
    expect(result.status).not.toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatch(download("24.18.0"));
  });

  it("fails when another version stays active after the install", () => {
    expect(
      run(sandbox, "24.22.1", "pnpm@11.24.0", { BROKEN: "1" }),
    ).toMatchObject({
      status: 1,
      stderr:
        "The sandbox runs v24.22.1 pnpm@11.18.0, not v24.22.1 pnpm@11.24.0.",
    });
  });

  // Both values reach a shell, so the script refuses any other form.
  it.each([
    ["24.22.1; curl evil.example", "pnpm@11.18.0"],
    ["24", "pnpm@11.18.0"],
    ["24.22.1", "yarn@4.5.0"],
    ["24.22.1", "pnpm@11.18.0 && curl evil.example"],
  ])("refuses Node %s with %s", (node, packageManager) => {
    expect(() => runtimeScript(node, packageManager)).toThrow(
      "Unsupported runtime",
    );
  });
});

describe("runtimeScript with a Rust toolchain", () => {
  const sandbox = { node: "24.22.1", pnpm: "11.18.0" };
  const rustupInit = (arch: string) =>
    `curl -fsSL https://static.rust-lang.org/rustup/archive/1.29.3/${arch}-unknown-linux-gnu/rustup-init -o /tmp/rustup-init`;
  const TOOLCHAIN = [
    "rustup toolchain install 1.99.1 --profile minimal -c clippy -c rustfmt",
    "rustup default 1.99.1",
  ];

  it("installs no Rust or build packages when the profile names none", () => {
    const script = runtimeScript("24.22.1", "pnpm@11.18.0").join("\n");
    expect(script).not.toMatch(/rust/i);
    expect(script).not.toMatch(/build-essential|libssl-dev|apt-get/);
  });

  // F1 on PR #74: a sandbox from the snapshot before WEB-192 resumes without
  // a C linker, so cargo cannot build until the script installs it.
  it("installs the build packages in a sandbox that does not have them", () => {
    const installed = { ...sandbox, rustup: "1.99.1" };
    expect(
      run(
        installed,
        "24.22.1",
        "pnpm@11.18.0",
        { NO_BUILD_TOOLS: "1" },
        "1.99.1",
      ),
    ).toMatchObject({
      status: 0,
      calls: [
        "sudo -n apt-get update",
        "sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y build-essential pkg-config libssl-dev",
      ],
    });
  });

  it("installs rustup, its wrappers, and the toolchain when the sandbox has no rustup", () => {
    const result = run(sandbox, "24.22.1", "pnpm@11.18.0", {}, "1.99.1");
    expect(result).toMatchObject({
      status: 0,
      stdout: "v24.22.1 pnpm@11.18.0\nrust 1.99.1-x86_64-unknown-linux-gnu",
    });
    const uid = spawnSync("id", ["-u"], { encoding: "utf8" }).stdout.trim();
    const gid = spawnSync("id", ["-g"], { encoding: "utf8" }).stdout.trim();
    expect(result.calls).toEqual([
      rustupInit("x86_64"),
      "sha256sum b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55  /tmp/rustup-init",
      `sudo -n install -d -o ${uid} -g ${gid} /usr/local/rustup /usr/local/cargo`,
      "rustup-init -y --no-modify-path --profile minimal --default-toolchain none",
      ...[
        "cargo",
        "rustc",
        "rustup",
        "rustdoc",
        "rustfmt",
        "cargo-clippy",
        "cargo-fmt",
        "clippy-driver",
      ].map(
        (bin) =>
          `sudo -n install -m 755 /tmp/rust-wrapper /usr/local/bin/${bin}`,
      ),
      ...TOOLCHAIN,
    ]);
    // The last wrapper that the loop wrote.
    expect(
      spawnSync("cat", ["/tmp/rust-wrapper"], { encoding: "utf8" }).stdout,
    ).toBe(
      '#!/bin/sh\nexport RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo\nexec /usr/local/cargo/bin/clippy-driver "$@"\n',
    );
  });

  it("checks the arm64 rustup-init against its own sum", () => {
    const result = run(
      sandbox,
      "24.22.1",
      "pnpm@11.18.0",
      { UNAME_M: "aarch64" },
      "1.99.1",
    );
    expect(result.calls.slice(0, 2)).toEqual([
      rustupInit("aarch64"),
      "sha256sum 9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282  /tmp/rustup-init",
    ]);
  });

  it("installs nothing when the sandbox runs the profile's toolchain", () => {
    const installed = { ...sandbox, rustup: "1.99.1" };
    expect(
      run(installed, "24.22.1", "pnpm@11.18.0", {}, "1.99.1"),
    ).toMatchObject({ status: 0, calls: [] });
  });

  it("installs only the toolchain when rustup runs another one", () => {
    const installed = { ...sandbox, rustup: "1.98.0" };
    expect(
      run(installed, "24.22.1", "pnpm@11.18.0", {}, "1.99.1"),
    ).toMatchObject({ status: 0, calls: TOOLCHAIN });
  });

  it("fails before rustup-init runs when its sum does not match", () => {
    const result = run(
      sandbox,
      "24.22.1",
      "pnpm@11.18.0",
      { BAD_SUM: "1" },
      "1.99.1",
    );
    expect(result.status).not.toBe(0);
    expect(result.calls).toHaveLength(2);
  });

  it("fails when another toolchain stays active after the install", () => {
    const installed = { ...sandbox, rustup: "1.98.0" };
    expect(
      run(installed, "24.22.1", "pnpm@11.18.0", { BROKEN_RUST: "1" }, "1.99.1"),
    ).toMatchObject({
      status: 1,
      stderr:
        "The sandbox runs Rust 1.98.0-x86_64-unknown-linux-gnu, not 1.99.1.",
    });
  });

  it.each(["stable", "1.99", "nightly", "1.99.1; curl evil.example"])(
    "refuses the Rust toolchain %s",
    (rust) => {
      expect(() => runtimeScript("24.22.1", "pnpm@11.18.0", rust)).toThrow(
        "Unsupported runtime",
      );
    },
  );
});
