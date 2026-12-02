import { gui } from "@opencode/plugin/gui/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [gui()],
  // The same bundle is evaluated in Electron main, where DOM-based package exports cannot initialize.
  resolve: { conditions: ["module", "node", "development|production"] },
});
