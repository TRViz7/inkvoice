import react from "@vitejs/plugin-react";
import { inkData } from "./scripts/inkData";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Plugin, type PreviewServer, type ViteDevServer } from "vite";
import { configDefaults, defineConfig } from "vitest/config";
import {
  authCookieHeader,
  basicAuthChallenge,
  isAuthCookieAuthorized,
  isBasicAuthAuthorized,
  resolveBasicAuthConfig
} from "./src/gateway/auth";

export default defineConfig({
  plugins: [react(), inkVoiceBasicAuth(), inkData()],
  test: {
    exclude: [...configDefaults.exclude, "**/.inkvoice/**", "**/dist/**"]
  },
  build: {
    outDir: "dist/web",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("scheduler")) return "vendor-react";
          if (id.includes("@tanstack")) return "vendor-tanstack";
          if (id.includes("lucide-react")) return "vendor-icons";
          return "vendor";
        }
      }
    }
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:4318",
      "/events": {
        target: "ws://127.0.0.1:4318",
        ws: true
      }
    }
  }
});

function inkVoiceBasicAuth(): Plugin {
  return {
    name: "inkvoice-basic-auth",
    configureServer: installBasicAuthMiddleware,
    configurePreviewServer: installBasicAuthMiddleware
  };
}

function installBasicAuthMiddleware(server: ViteDevServer | PreviewServer) {
  const authConfig = resolveBasicAuthConfig();
  if (!authConfig) return;

  server.middlewares.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
    if (isAuthCookieAuthorized(request.headers.cookie, authConfig)) {
      next();
      return;
    }

    if (isBasicAuthAuthorized(request.headers.authorization, authConfig)) {
      response.setHeader("Set-Cookie", authCookieHeader(authConfig));
      next();
      return;
    }

    response.statusCode = 401;
    response.setHeader("WWW-Authenticate", basicAuthChallenge(authConfig));
    response.end("Authentication required.");
  });
}
