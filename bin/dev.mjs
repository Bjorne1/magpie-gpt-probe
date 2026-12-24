#!/usr/bin/env bun
import { resolveApiKey, resolveDataDir, resolveGatewayUrl, resolvePort } from "../src/config.mjs";
import { startProbeServer } from "../src/server.mjs";

const port = resolvePort();
const gatewayUrl = resolveGatewayUrl();
const apiKey = resolveApiKey();
const dataDir = resolveDataDir();

const srv = await startProbeServer({ port, gatewayUrl, apiKey, dataDir });
console.log(`GPT Probe dev server running at ${srv.url} (gateway: ${gatewayUrl})`);

process.on("SIGINT", () => {
  srv.close();
  process.exit(0);
});
process.on("SIGTERM", () => {
  srv.close();
  process.exit(0);
});
