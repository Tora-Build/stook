import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// web3.js and the wallet adapter expect Buffer / process / global in the
// browser; `src/lib/polyfills.ts` sets them before anything else loads.
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { buffer: "buffer/" } },
  define: { "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"), global: "globalThis" },
  optimizeDeps: { include: ["buffer"] },
  // Libraries in their own files, so a deploy that only changes the app leaves
  // them cached in returning visitors' browsers.
  build: { rollupOptions: { output: { manualChunks: {
    react: ["react", "react-dom", "react-router-dom", "@tanstack/react-query"],
    solana: ["@solana/web3.js"],
    wallet: ["@solana/wallet-adapter-base", "@solana/wallet-adapter-react", "@solana/wallet-adapter-react-ui"],
  } } } },
  // The data routes live in the site's Worker; in dev, read the deployed ones.
  // LEDGER_DEV_URL points /history at a ledger run locally (infra/ledger,
  // e.g. http://127.0.0.1:8792) instead.
  server: { port: 5180, strictPort: true, proxy: {
    ...Object.fromEntries(["/prices", "/chart", "/usd", "/coins", "/pyth"].map((p) => [p, { target: "https://stookstreet.xyz", changeOrigin: true }])),
    "/history": { target: process.env.LEDGER_DEV_URL || "https://stookstreet.xyz", changeOrigin: true },
    "/leaderboard": { target: process.env.LEDGER_DEV_URL || "https://stookstreet.xyz", changeOrigin: true },
    "/days": { target: "https://stookstreet.xyz", changeOrigin: true },
    // The combo: the deployed site serves /combo; a local ledger answers only by the board's path.
    "/combo": process.env.LEDGER_DEV_URL
      ? { target: process.env.LEDGER_DEV_URL, changeOrigin: true, rewrite: (p: string) => p.replace(/^\/combo\/status\?/, "/leaderboard?combo=status&").replace(/^\/combo\?/, "/leaderboard?combo=1&") }
      : { target: "https://stookstreet.xyz", changeOrigin: true },
    "/houses": { target: process.env.LEDGER_DEV_URL || "https://stookstreet.xyz", changeOrigin: true },
    "/api": { target: process.env.ACTIONS_DEV_URL || "https://stookstreet.xyz", changeOrigin: true },
    "/chatter": { target: "https://stookstreet.xyz", changeOrigin: true },
  } },
});
