import { resolveApiKey, resolveDataDir, resolveGatewayUrl, resolvePort } from "./src/config.mjs";
import { startProbeServer } from "./src/server.mjs";

let activeServer = null;

export default {
  id: "magpie-gpt-probe",
  async server(_input, options = {}) {
    const port = resolvePort(options?.port);
    const gatewayUrl = resolveGatewayUrl(options?.gateway);
    const apiKey = resolveApiKey(options?.apiKey);
    const dataDir = resolveDataDir(options?.dataDir);

    if (activeServer) {
      try {
        activeServer.close();
      } catch {}
      activeServer = null;
    }

    try {
      activeServer = await startProbeServer({
        port,
        gatewayUrl,
        apiKey,
        dataDir,
      });
      console.error(`[magpie-gpt-probe] listening on ${activeServer.url} -> gateway ${gatewayUrl}`);
    } catch (err) {
      console.error(`[magpie-gpt-probe] failed to start on port ${port}:`, err?.message || err);
    }

    return {};
  },
};
