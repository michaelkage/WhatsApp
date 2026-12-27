import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/WhatsApp/app/",
  plugins: [react()],
  server: { port: 5173 },
  build: {
    outDir: "../docs/app",
    emptyOutDir: true
  }
});
