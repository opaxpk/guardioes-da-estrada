import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { defineConfig, type Plugin } from "vite";

/** Escreve dist/sw.js com a lista de ficheiros da versão acabada de construir. */
function serviceWorker(): Plugin {
  return {
    name: "guardioes-sw",
    apply: "build",
    closeBundle() {
      const dist = join(import.meta.dirname, "dist");
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          if (statSync(full).isDirectory()) walk(full);
          else files.push("/" + relative(dist, full).split("\\").join("/"));
        }
      };
      walk(dist);
      const precache = files
        .filter((f) => f !== "/sw.js" && f !== "/_headers" && !f.endsWith(".map") && f !== "/icons/icon-512.png")
        .map((f) => (f === "/index.html" ? "/" : f));
      const versionFile = readFileSync(join(import.meta.dirname, "src/shared/version.ts"), "utf8");
      const version = /APP_VERSION = "([^"]+)"/.exec(versionFile)?.[1] ?? "dev";
      const template = readFileSync(join(import.meta.dirname, "src/client/sw-template.js"), "utf8");
      writeFileSync(
        join(dist, "sw.js"),
        template.replaceAll("__VERSION__", version).replaceAll("__FILES__", JSON.stringify(precache)),
      );
    },
  };
}

export default defineConfig({
  plugins: [serviceWorker()],
  build: { target: "es2022", sourcemap: false },
  server: {
    proxy: { "/api": { target: "http://localhost:8787", ws: true } },
  },
});
