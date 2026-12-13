import { defineSandbox } from "eve/sandbox";
import { VercelSandbox } from "eve/sandbox/vercel";
import {
  DEFAULT_NODE_VERSION,
  DEFAULT_PACKAGE_MANAGER,
  DEFAULT_VCPUS,
  NODE_VERSION,
  PACKAGE_MANAGER,
  RUST_TOOLCHAIN,
} from "./lib/db/schema";

// rustup-init 1.29.3 and its sha256 from the release's rustup-init.sha256.
const RUSTUP = {
  url: "https://static.rust-lang.org/rustup/archive/1.29.3/{arch}-unknown-linux-gnu/rustup-init",
  sha256: {
    x86_64: "b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55",
    aarch64: "9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282",
  },
};
const RUST_HOMES = "RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo";
// The rustup proxies that a review's shell finds on PATH. Each wrapper sets
// both homes, so a command finds the toolchain whatever its HOME is.
const RUST_BINARIES = [
  "cargo",
  "rustc",
  "rustup",
  "rustdoc",
  "rustfmt",
  "cargo-clippy",
  "cargo-fmt",
  "clippy-driver",
];
// A C compiler, linker, and OpenSSL headers, so a Rust crate can build.
const RUST_BUILD_PACKAGES = "build-essential pkg-config libssl-dev";

/**
 * The script lines that install the build packages and rustup unless the
 * sandbox has them, and make the profile's toolchain the default, with clippy
 * and rustfmt. The snapshot has the build packages, but a sandbox from an older
 * snapshot resumes without them. In the checkout, a rust-toolchain.toml selects
 * its own toolchain, which rustup installs on first use, as in the repository's
 * CI.
 */
function rustScript(rust: string): string[] {
  const wrapper = `#!/bin/sh\\nexport ${RUST_HOMES}\\nexec /usr/local/cargo/bin/%s "$@"\\n`;
  return [
    `if ! dpkg -s ${RUST_BUILD_PACKAGES} >/dev/null 2>&1; then`,
    "  sudo -n apt-get update",
    `  sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y ${RUST_BUILD_PACKAGES}`,
    "fi",
    "if ! command -v rustup >/dev/null 2>&1; then",
    "  rarch=$(uname -m)",
    `  rsum=$([ "$rarch" = aarch64 ] && echo ${RUSTUP.sha256.aarch64} || echo ${RUSTUP.sha256.x86_64})`,
    `  curl -fsSL "${RUSTUP.url.replace("{arch}", "$rarch")}" -o /tmp/rustup-init`,
    '  echo "$rsum  /tmp/rustup-init" | sha256sum -c -',
    "  chmod 755 /tmp/rustup-init",
    '  sudo -n install -d -o "$(id -u)" -g "$(id -g)" /usr/local/rustup /usr/local/cargo',
    `  env ${RUST_HOMES} /tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain none`,
    `  for bin in ${RUST_BINARIES.join(" ")}; do`,
    `    printf '${wrapper}' "$bin" > /tmp/rust-wrapper`,
    '    sudo -n install -m 755 /tmp/rust-wrapper "/usr/local/bin/$bin"',
    "  done",
    "fi",
    "rust_active=$(rustup show active-toolchain 2>/dev/null | cut -d' ' -f1 || true)",
    `if [ "\${rust_active#${rust}-}" = "$rust_active" ]; then`,
    `  rustup toolchain install ${rust} --profile minimal -c clippy -c rustfmt`,
    `  rustup default ${rust}`,
    "fi",
    "rust_active=$(rustup show active-toolchain 2>/dev/null | cut -d' ' -f1 || true)",
    `if [ "\${rust_active#${rust}-}" = "$rust_active" ]; then`,
    `  echo "The sandbox runs Rust \${rust_active:-none}, not ${rust}." >&2`,
    "  exit 1",
    "fi",
    'echo "rust $rust_active"',
  ];
}

/**
 * The script lines that give the sandbox a Node version and a package manager,
 * such as pnpm@11.18.0, unless it has them, and the Rust toolchain when the
 * profile names one. The script runs in /tmp, so a checkout's package.json,
 * .npmrc, or rust-toolchain.toml cannot change a version or the registry. A new
 * Node replaces the old Node's npm. The script fails when another version stays
 * active, such as one earlier on PATH, so a review never runs on a runtime that
 * its profile does not name. Each value reaches a shell, so a value that does
 * not match its pattern throws.
 */
export function runtimeScript(
  node: string,
  packageManager: string,
  rust: string | null = null,
): string[] {
  if (
    !NODE_VERSION.test(node) ||
    !PACKAGE_MANAGER.test(packageManager) ||
    (rust !== null && !RUST_TOOLCHAIN.test(rust))
  ) {
    throw new Error(
      `Unsupported runtime: Node ${node}, ${packageManager}, Rust ${rust}`,
    );
  }
  const [name, version] = packageManager.split("@");
  return [
    "(",
    "cd /tmp",
    `if [ "$(node --version 2>/dev/null)" != "v${node}" ]; then`,
    '  arch=$(uname -m | sed "s/x86_64/x64/;s/aarch64/arm64/")',
    `  curl -fsSL "https://nodejs.org/dist/v${node}/node-v${node}-linux-$arch.tar.xz" -o /tmp/node.tar.xz`,
    "  sudo -n rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack",
    "  sudo -n tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1",
    "fi",
    `if [ "$(${name} --version 2>/dev/null)" != "${version}" ]; then`,
    `  sudo -n npm install -g ${packageManager}`,
    "fi",
    `active="$(node --version) ${name}@$(${name} --version)"`,
    `if [ "$active" != "v${node} ${packageManager}" ]; then`,
    `  echo "The sandbox runs $active, not v${node} ${packageManager}." >&2`,
    "  exit 1",
    "fi",
    'echo "$active"',
    ...(rust === null ? [] : rustScript(rust)),
    ")",
  ];
}

const START_POSTGRES = `#!/usr/bin/env bash
set -euo pipefail
version=$(ls /usr/lib/postgresql | sort -V | tail -1)
sudo -n sed -i -E 's/(scram-sha-256|md5|peer)$/trust/' "/etc/postgresql/$version/main/pg_hba.conf"
sudo -n pg_ctlcluster "$version" main restart 2>/dev/null || sudo -n pg_ctlcluster "$version" main start
sudo -n -u postgres createuser --superuser "$(whoami)" 2>/dev/null || true
sudo -n -u postgres createdb --owner "$(whoami)" "$(whoami)" 2>/dev/null || true
echo "postgres://$(whoami)@localhost:5432/$(whoami)"
`;

export const environment = VercelSandbox.environment({
  prepare: async (sandbox) => {
    await sandbox.writeTextFile({
      path: "/tmp/start-postgres",
      content: START_POSTGRES,
    });
    const result = await sandbox.run({
      command: [
        "set -euo pipefail",
        "sudo -n apt-get update",
        `sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y postgresql xz-utils ${RUST_BUILD_PACKAGES}`,
        "pgversion=$(ls /usr/lib/postgresql | sort -V | tail -1)",
        'sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y "postgresql-$pgversion-pgvector"',
        ...runtimeScript(DEFAULT_NODE_VERSION, DEFAULT_PACKAGE_MANAGER),
        "sudo -n install -m 755 /tmp/start-postgres /usr/local/bin/start-postgres",
        "pgurl=$(start-postgres)",
        'psql "$pgurl" -v ON_ERROR_STOP=1 -c "CREATE EXTENSION IF NOT EXISTS vector"',
        'sudo -n pg_ctlcluster "$pgversion" main stop',
        "git --version && psql --version",
      ].join("\n"),
    });
    if (result.exitCode !== 0) {
      throw new Error(`Sandbox preparation failed: ${result.stderr}`);
    }
  },
});

// A new sandbox starts at the default vCPUs, because Eve's GitHub channel
// opens it before the turn names a repository. checkout_pr gives a review's
// sandbox the vCPUs of its repository's settings.
export default defineSandbox(() =>
  environment.open({ resources: { vcpus: DEFAULT_VCPUS } }),
);
