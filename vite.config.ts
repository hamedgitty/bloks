import { cpSync, createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// The catalogues are imported with `with { type: "json" }`, which Node
// needs (the tests load them) and the build strips. The dev server serves
// JSON as a JavaScript module, so a browser told to expect JSON refuses it
// and every language falls back to English: dropped here, in dev only.
const catalogueImports: Plugin = {
  name: "bloks-catalogue-imports",
  apply: "serve",
  enforce: "pre",
  transform(code, id) {
    if (!id.endsWith("/src/lib/i18n.ts")) return;
    return code.replace(/(import\("\.\.\/locales\/[\w-]+\.json"), \{ with: \{ type: "json" \} \}\)/g, "$1)");
  },
};

// A canvas (src/components/canvas) draws its words in Excalidraw's own
// fonts, which it fetches the first time a canvas needs one. Left alone it
// fetches them from a CDN, which the app's page may not reach (its
// connect-src is 'self', server/index.ts) and which a local-first app has
// no business asking. So they are served from the app's own origin, under
// EXCALIDRAW_ASSETS (the canvas names the same path): read from node_modules in development, copied beside
// the build otherwise. Xiaolai, the hand-drawn face for Chinese, Japanese
// and Korean, is twelve megabytes and stays out; words in those scripts
// are drawn in the system's own face instead.
const EXCALIDRAW_ASSETS = "/excalidraw-assets/";
const EXCALIDRAW_FONTS = fileURLToPath(new URL("./node_modules/@excalidraw/excalidraw/dist/prod/fonts", import.meta.url));
const keepFont = (path: string) => !path.split(sep).includes("Xiaolai");
const excalidrawFonts: Plugin = {
  name: "bloks-excalidraw-fonts",
  configureServer(server) {
    server.middlewares.use(EXCALIDRAW_ASSETS, (req, res, next) => {
      const wanted = decodeURIComponent((req.url ?? "").split("?")[0]).replace(/^\/+/, "");
      if (!wanted.startsWith("fonts/")) return next();
      const root = realpathSync(EXCALIDRAW_FONTS);
      const file = resolve(root, wanted.slice("fonts/".length));
      const rel = relative(root, file);
      if (!rel || rel.startsWith("..") || !keepFont(file) || !existsSync(file) || !statSync(file).isFile()) return next();
      res.setHeader("content-type", "font/woff2");
      createReadStream(file).pipe(res);
    });
  },
  writeBundle(options) {
    if (!options.dir || !existsSync(EXCALIDRAW_FONTS)) return;
    cpSync(EXCALIDRAW_FONTS, join(options.dir, EXCALIDRAW_ASSETS, "fonts"), { recursive: true, filter: keepFont });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), catalogueImports, excalidrawFonts],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // The OpenUI renderer's development inspector, swapped for nothing:
      // see the note in the file it points at.
      "@openuidev/devtools": fileURLToPath(new URL("./src/lib/genui/no-devtools.ts", import.meta.url)),
    },
  },
  server: {
    // Pinned to IPv4. Left to chance, "localhost" resolves to ::1 for
    // some clients and 127.0.0.1 for others, and the Electron window is
    // one of the ones that guesses wrong.
    host: "127.0.0.1",
    port: 5199,
    // Build output lives inside the repo, and watching it means every
    // package run reloads the browser mid-edit.
    watch: {
      ignored: ["**/release/**", "**/build/**", "**/dist/**", "**/electron/resources/**"],
    },
    // In development the app and the harness are two processes, so the
    // API is proxied to keep the browser on a single origin, exactly as
    // it is when packaged.
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${process.env.BLOKS_PORT || 8799}`,
      },
    },
  },
});
