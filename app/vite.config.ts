import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { cpSync } from "node:fs";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), {
    name: "runtime-public-assets",
    apply: "build",
    async writeBundle({ dir }) {
      if (!dir) throw new Error("Expected a desktop output directory");
      const source = path.resolve(__dirname, "public");
      const frames: string[] = [];
      cpSync(source, dir, {
        recursive: true,
        filter: file => {
          const relative = path.relative(source, file).split(path.sep).join("/");
          if (/^pet\/siamese\/[^/]+\/\d{4}\.webp$/.test(relative)) {
            frames.push(relative);
            return false;
          }
          if (relative === "devlauncher-icon.png") return false;
          return !/^pet\/siamese\/[^/]+\/(frames|alpha\.png)$/.test(relative);
        },
      });
      // Encode from the original frames only at build time. Keep alpha and
      // dimensions intact so animation layout and hit testing remain unchanged.
      const { default: sharp } = await import("sharp");
      await Promise.all(frames.map(relative =>
        sharp(path.join(source, relative))
          .webp({ quality: 90, alphaQuality: 100, effort: 5 })
          .toFile(path.join(dir, relative))
      ));
      // The largest desktop logo is 52 CSS pixels. Leave room for 4x displays.
      await sharp(path.join(source, "devlauncher-icon.png"))
        .resize({ width: 256, withoutEnlargement: true })
        .png({ compressionLevel: 9 })
        .toFile(path.join(dir, "devlauncher-icon.png"));
    },
  }],
  build: {
    copyPublicDir: false,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "index.html"),
        shared: path.resolve(__dirname, "codex-shared.html"),
      },
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
