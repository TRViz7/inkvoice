import react from "@vitejs/plugin-react";
import { renameSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import { inkData } from "./scripts/inkData";

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    inkData({ includeFontBinaries: true }),
    {
      name: "rename-showcase-index",
      closeBundle() {
        const outDir = resolve(process.cwd(), "dist/showcase");
        const src = resolve(outDir, "showcase.html");
        const dst = resolve(outDir, "index.html");
        if (existsSync(src)) renameSync(src, dst);
      }
    }
  ],
  build: {
    outDir: "dist/showcase",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(process.cwd(), "showcase.html")
      }
    }
  }
});
