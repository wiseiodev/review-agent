import { withEve } from "eve/next";
import type { NextConfig } from "next";

// The admin and the agent deploy as one Vercel project. withEve sends
// /eve/v1/* to the agent service. `pnpm typecheck` checks the admin with the
// repository's TypeScript, so the build skips Next.js's own type check.
const nextConfig: NextConfig = {
  typescript: { ignoreBuildErrors: true },
};

export default withEve(nextConfig);
