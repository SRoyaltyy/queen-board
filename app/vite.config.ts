import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "..");

const MIME: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".js": "application/javascript",
  ".wasm": "application/wasm",
  ".json": "application/json",
};

/** Serve repo-root static chess assets (/pieces, /coach, /stockfish-lite.*) during `vite dev`. */
function serveRootStaticAssets(): Plugin {
  return {
    name: "serve-root-chess-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const cleanUrl = (req.url || "").split("?")[0];
        if (
          cleanUrl.startsWith("/pieces/") ||
          cleanUrl.startsWith("/coach/") ||
          cleanUrl === "/stockfish-lite.js" ||
          cleanUrl === "/stockfish-lite.wasm"
        ) {
          const filePath = path.join(REPO_ROOT, cleanUrl.slice(1));
          if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            const ext = path.extname(filePath).toLowerCase();
            res.setHeader("Content-Type", MIME[ext] || "application/octet-stream");
            fs.createReadStream(filePath).pipe(res);
            return;
          }
        }
        next();
      });
    },
  };
}

export default defineConfig({
  base: "./",
  publicDir: false,
  plugins: [react(), serveRootStaticAssets()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
