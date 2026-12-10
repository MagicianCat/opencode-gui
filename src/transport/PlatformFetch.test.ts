import { Agent, createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { platformFetch } from "./PlatformFetch";

it("uses the direct Node connection and preserves request bodies and streamed responses", async () => {
  const requests: Array<{ path?: string; body: string }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, body: Buffer.concat(chunks).toString() });
    if (request.url === "/authorizations") {
      response.writeHead(307, { Location: "/next" }).end();
    } else {
      response.writeHead(200, { "Content-Type": "text/event-stream", "Content-Encoding": "gzip" });
      response.end(gzipSync("data: ready\n\n"));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");

  const connection = vi.spyOn(Agent.prototype, "createConnection")
    .mockImplementation(() => connect(address.port, "127.0.0.1"));
  const hostFetch = vi.fn().mockRejectedValue(new Error("Must not use the host fetch"));
  vi.stubGlobal("fetch", hostFetch);
  vi.stubEnv("HTTP_PROXY", "http://127.0.0.1:1");
  vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:1");
  try {
    const response = await platformFetch("http://10.154.76.195/authorizations", {
      method: "POST", body: Buffer.from("payload"), signal: AbortSignal.timeout(5000),
    });
    expect(await response.text()).toBe("data: ready\n\n");
    expect(requests).toEqual([
      { path: "/authorizations", body: "payload" },
      { path: "/next", body: "payload" },
    ]);
    expect(hostFetch).not.toHaveBeenCalled();
  } finally {
    connection.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server.close();
    server.closeAllConnections();
  }
});
