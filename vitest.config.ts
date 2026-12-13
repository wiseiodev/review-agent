import { configDefaults, defineConfig } from "vitest/config";

// The settings of a made-up deployment.
export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".eve/**", ".context/**"],
    env: {
      GITHUB_APP_SLUG: "review-agent",
      LINEAR_CONNECTOR: "linear/review-agent",
      VERCEL_PROJECT_PRODUCTION_URL: "reviews.example.com",
    },
  },
});
