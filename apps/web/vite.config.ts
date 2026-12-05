import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Owner app (React). Built to apps/web/dist and served by the Guard on :4002.
// `npm run dev:web` gives hot reload on :5173 with the API proxied to the Guard.
export default defineConfig({
  root: here("."),
  plugins: [react()],
  build: {
    outDir: here("dist"),
    emptyOutDir: true,
    rollupOptions: { input: { main: here("index.html"), approve: here("approve.html") } },
  },
  server: { port: 5173, proxy: { "/api": "http://localhost:4002" } },
});
