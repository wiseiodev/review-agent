// Stops a deploy that misses a required setting, so a wrong name never shows up
// later as a review that does not start. docs/setup.md explains each one.
const REQUIRED = [
  "GITHUB_APP_SLUG",
  "ADMIN_GITHUB_ORG",
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "ADMIN_SESSION_SECRET",
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
];

const missing = REQUIRED.filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  console.error(
    `This deployment misses ${missing.length === 1 ? "a setting" : "settings"}: ${missing.join(", ")}. See docs/setup.md.`,
  );
  process.exit(1);
}
