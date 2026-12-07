// npm's prepare lifecycle: installs the git hooks (husky) for local development.
// Skipped outside a git checkout (for example when installed as a dependency), in CI (CI env var),
// or with HUSKY=0. Does not touch the network.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import process from "node:process";

const skipHooks = !existsSync(".git") || !!process.env.CI || process.env.HUSKY === "0";
if (!skipHooks) {
  execSync("npx --no-install husky", { stdio: "inherit" });
}
