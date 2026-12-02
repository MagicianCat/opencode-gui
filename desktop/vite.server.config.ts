import { isBuiltin } from "node:module";
import { defineConfig } from "vite";

export default defineConfig({
  resolve: { conditions: ["module", "node", "development|production"] },
  build: {
    emptyOutDir: false,
    target: "node22",
    lib: {
      entry: { server: "src/asdm/server.ts", "asdm-rpc": "src/asdm/rpc.ts" },
      formats: ["es"], fileName: (_format, name) => `${name}.js`,
    },
    rollupOptions: { external: isBuiltin },
  },
});
