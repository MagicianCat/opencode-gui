import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformClient } from "./PlatformClient";

class MemorySecrets {
  values = new Map<string, string>();
  get(key: string) { return Promise.resolve(this.values.get(key)); }
  store(key: string, value: string) { this.values.set(key, value); return Promise.resolve(); }
  delete(key: string) { this.values.delete(key); return Promise.resolve(); }
}

describe("PlatformClient", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it("stores only refresh token and sends authoritative environment", async () => {
    const secrets = new MemorySecrets(); secrets.values.set("yantuOpenCode.refreshToken", "refresh-1");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ accessToken: "access-1", refreshToken: "refresh-2" }))
      .mockResolvedValueOnce(response({ runKey: "run-1", status: "QUEUED" }, 202));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1/", secrets });
    const run = await client.sendMessage("session-1", "hello", "LINUX");
    expect(run.runKey).toBe("run-1");
    expect(secrets.values.get("yantuOpenCode.refreshToken")).toBe("refresh-2");
    const request = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(request[0]).toBe("http://localhost/api/v1/agent/sessions/session-1/messages");
    expect(JSON.parse(String(request[1].body))).toEqual({ content: "hello", context: { platform: "OPENCODE", osType: "LINUX" } });
  });
  it("refreshes exactly once after 401", async () => {
    const secrets = new MemorySecrets(); secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ accessToken: "expired" })).mockResolvedValueOnce(response({}, 401)).mockResolvedValueOnce(response({ accessToken: "fresh" })).mockResolvedValueOnce(response([]));
    vi.stubGlobal("fetch", fetchMock); const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.sessions()).resolves.toEqual([]); expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("normalizes nested create response and restores run history", async () => {
    const secrets = new MemorySecrets(); secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ accessToken: "access" })).mockResolvedValueOnce(response({ session: { sessionKey: "session-1", title: "New" }, messages: [], latestRun: null, latestRecommendation: null })).mockResolvedValueOnce(response({ session: { sessionKey: "session-1" }, messages: [{ sequenceNo: 1, role: "USER", content: "hello", runKey: "run-1" }], latestRun: { runKey: "run-1", status: "RUNNING" }, latestRecommendation: { items: [{ skillKey: "tdd" }] } })).mockResolvedValueOnce(response(undefined, 204));
    vi.stubGlobal("fetch", fetchMock); const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.createSession("MACOS")).resolves.toMatchObject({ sessionKey: "session-1" });
    await expect(client.session("session-1")).resolves.toMatchObject({ messages: [{ id: "1", runKey: "run-1" }], latestRun: { runKey: "run-1", status: "RUNNING" }, recommendations: [{ skillKey: "tdd" }] });
    await client.cancelRun("run-1"); expect(fetchMock.mock.calls[3]?.[0]).toBe("http://localhost/api/v1/agent/runs/run-1:cancel");
  });
  it("keeps each historical recommendation bound to its originating run", async () => {
    const secrets = new MemorySecrets(); secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ accessToken: "access" })).mockResolvedValueOnce(response({
      messages: [
        { sequenceNo: 1, role: "ASSISTANT", content: "first", runKey: "run-1", recommendation: { items: [{ skillKey: "skill-one" }] } },
        { sequenceNo: 2, role: "ASSISTANT", content: "second", runKey: "run-2", recommendation: { items: [{ skillKey: "skill-two" }] } },
      ],
      latestRun: { runKey: "run-2", status: "SUCCEEDED" },
      latestRecommendation: { items: [{ skillKey: "skill-two" }] },
    }));
    vi.stubGlobal("fetch", fetchMock); const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.session("session-1")).resolves.toMatchObject({ recommendations: [{ skillKey: "skill-one", runKey: "run-1" }, { skillKey: "skill-two", runKey: "run-2" }] });
  });
  it("keeps structured resource cards in history and downloads from their originating run", async () => {
    const secrets = new MemorySecrets();
    secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const wikiId = "10ad2a43-0bf7-446e-9caa-9d63c58e6744";
    const asdmId = "a10d5cbf-419c-42ba-a637-394f75f5fe6b";
    const items = [
      { itemId: wikiId, type: "DOCUMENT", title: "Wiki" },
      { itemId: asdmId, type: "ASDM-TOOL", title: "ASDM", assetId: 13 },
      { itemId: "e75a6cae-98ac-417c-ae93-dc6cfbe2b3b8", type: "CONTEXT", title: "上下文" },
      { itemId: "59cebc7f-0364-4809-b79e-75fb2311e8cb", type: "RULES", title: "规约" },
    ];
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ accessToken: "access" }))
      .mockResolvedValueOnce(response({ messages: [{
        sequenceNo: 1, role: "ASSISTANT", content: "请查看资源卡片", runKey: "run-1",
        resourceDelivery: { items: [...items, { itemId: "invalid", type: "DOCUMENT" }] },
      }] }))
      .mockResolvedValueOnce(new Response("# 文档", { headers: { "Content-Type": "text/markdown" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    const detail = await client.session("session-1");
    expect(detail.messages[0]).toMatchObject({ archiveResources: items, runKey: "run-1" });
    expect((await client.downloadResourceArchive("run-1", wikiId, "md")).toString()).toBe("# 文档");
    expect(fetchMock.mock.calls[2][0]).toBe(`http://localhost/api/v1/agent/runs/run-1/resource-downloads/${wikiId}`);
  });
  it("builds verification URL only from server user_code and supports cancellation", async () => {
    const secrets = new MemorySecrets(); const fetchMock = vi.fn().mockResolvedValueOnce(response({ deviceCode: "device", userCode: "ABCD-1234", verificationUri: "https://platform.example/ide/authorize?untrusted=drop", expiresIn: 60, pollInterval: 1 })); vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "https://platform.example/api/v1", secrets }); const login = await client.beginDeviceLogin();
    expect(login.userCode).toBe("ABCD-1234"); expect(login.verificationUriComplete).toBe("https://platform.example/ide/authorize?user_code=ABCD-1234"); login.cancel(); await expect(login.poll()).rejects.toMatchObject({ name: "AbortError" }); expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("validates origin before touching secrets or network", async () => {
    const secrets = new MemorySecrets(); const get = vi.spyOn(secrets, "get"); const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock); const client = new PlatformClient({ apiBaseUrl: () => "http://evil.example/api", secrets });
    await expect(client.restore()).rejects.toThrow(/HTTPS/); expect(get).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it("checks platform skill updates in one request and creates an update bundle", async () => {
    const secrets = new MemorySecrets(); secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn().mockResolvedValueOnce(response({ accessToken: "access" })).mockResolvedValueOnce(response({ items: [{ skillKey: "brainstorming", displayName: "头脑风暴", latestVersionId: 42, latestVersion: "2.0.0" }] })).mockResolvedValueOnce(response({ id: 9, status: "AVAILABLE", items: [] }));
    vi.stubGlobal("fetch", fetchMock); const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.checkSkillUpdates("MACOS", ["brainstorming"])).resolves.toEqual([{ skillKey: "brainstorming", displayName: "头脑风暴", latestVersionId: 42, latestVersion: "2.0.0" }]);
    await client.createSkillUpdateBundle("MACOS", [42]);
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost/api/v1/skill-updates:check");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ platform: "OPENCODE", osType: "MACOS", skillKeys: ["brainstorming"] });
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({ platform: "OPENCODE", osType: "MACOS", rootVersionIds: [42], includeDependencies: true });
  });
  it("requests the OpenCode recommendation bundle and rejects non-ZIP content", async () => {
    const secrets = new MemorySecrets();
    secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ accessToken: "access" }))
      .mockResolvedValueOnce(response({ id: 9, platform: "OPENCODE", osType: "MACOS", resultStatus: "PARTIAL" }))
      .mockResolvedValueOnce(new Response("<html>service unavailable</html>"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.createBundle("run-1", "MACOS", ["sample"])).resolves.toMatchObject({ id: 9, resultStatus: "PARTIAL" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://localhost/api/v1/agent/runs/run-1/bundle");
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ platform: "OPENCODE", osType: "MACOS", skillKeys: ["sample"] });
    await expect(client.downloadBundle(9)).rejects.toThrow("ZIP");
  });
  it("validates Wiki output before returning bytes", async () => {
    const secrets = new MemorySecrets();
    secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ accessToken: "access" }))
      .mockResolvedValueOnce(new Response("# 设计", { headers: { "content-type": "text/markdown; charset=UTF-8" } }))
      .mockResolvedValueOnce(new Response("<html>login</html>", { headers: { "content-type": "text/plain" } }))
      .mockResolvedValueOnce(new Response("oversized", { headers: { "content-type": "text/markdown", "content-length": "52428801" } }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    expect((await client.downloadWikiDocument(1)).toString()).toBe("# 设计");
    await expect(client.downloadWikiDocument(2)).rejects.toThrow("HTML");
    await expect(client.downloadWikiDocument(3)).rejects.toThrow("体积");
  });
  it("shares a refresh across concurrent windows and preserves credentials on network failure", async () => {
    const secrets = new MemorySecrets();
    secrets.values.set("yantuOpenCode.refreshToken", "refresh");
    const fetchMock = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(response({ accessToken: "access", refreshToken: "renewed" }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PlatformClient({ apiBaseUrl: () => "http://localhost/api/v1", secrets });
    await expect(client.restore()).rejects.toThrow("offline");
    expect(secrets.values.get("yantuOpenCode.refreshToken")).toBe("refresh");
    await expect(Promise.all([client.restore(), client.restore()])).resolves.toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(secrets.values.get("yantuOpenCode.refreshToken")).toBe("renewed");
  });
});
function response(body: unknown, status = 200): Response { return new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } }); }
