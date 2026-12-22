import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  build: { outDir: "../dist", emptyOutDir: true, chunkSizeWarningLimit: 700 },
  server: {
    port: 5179,
    strictPort: true,
    proxy: { "/api": process.env.API_URL || "http://localhost:8794" },
  },
});
