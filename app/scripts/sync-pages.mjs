import fs from "node:fs";
import path from "node:path";

const APP_DIR = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.join(APP_DIR, "dist");
const REPO_ROOT = path.resolve(APP_DIR, "..");
const ROOT_ASSETS = path.join(REPO_ROOT, "assets");

if (!fs.existsSync(DIST_DIR)) {
  throw new Error("dist/ does not exist — run vite build first.");
}

// Replace root assets/ cleanly so stale hashes don't accumulate
if (fs.existsSync(ROOT_ASSETS)) {
  fs.rmSync(ROOT_ASSETS, { recursive: true, force: true });
}
fs.cpSync(path.join(DIST_DIR, "assets"), ROOT_ASSETS, { recursive: true });
fs.copyFileSync(path.join(DIST_DIR, "index.html"), path.join(REPO_ROOT, "index.html"));

console.log("[sync-pages] Updated root index.html and assets/ from app/dist/");
