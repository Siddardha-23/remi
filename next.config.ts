import { existsSync } from "node:fs";
import path from "node:path";
import type { NextConfig } from "next";

/**
 * Resolve the directory that actually holds `node_modules/next`, walking up
 * from this config file. In a normal checkout that is the project directory
 * itself; in a git worktree whose dependencies are installed once at the
 * repository root and shared, it is a parent directory. Turbopack otherwise
 * picks the nearest package-lock.json as the workspace root, which in a
 * worktree is the worktree (no node_modules there) and the build fails to
 * resolve `next`. Pinning `turbopack.root` to where node_modules really lives
 * fixes `next build` in both layouts.
 */
function resolveWorkspaceRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(path.join(dir, "node_modules", "next", "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return startDir; // reached the filesystem root; fall back to default
    }
    dir = parent;
  }
}

const nextConfig: NextConfig = {
  turbopack: {
    root: resolveWorkspaceRoot(__dirname),
  },
};

export default nextConfig;
