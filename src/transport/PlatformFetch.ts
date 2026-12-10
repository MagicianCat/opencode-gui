import { Agent as HttpAgent, ClientRequest } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { Readable } from "node:stream";
import tls from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const testOrigin = "http://10.154.76.195";
const productionOrigin = "https://yanshu.tkpension.internal";
const testAgent = new HttpAgent({ keepAlive: true });
let productionAgent: HttpsAgent | undefined;

function directAgent(origin: string): HttpAgent | undefined {
  if (origin === testOrigin) return testAgent;
  if (origin !== productionOrigin) return undefined;
  if (!productionAgent) {
    // Newer Node hosts can read the OS trust store without changing process-wide TLS settings.
    const systemTls = tls as typeof tls & {
      getCACertificates?: (type: "default" | "system") => string[];
    };
    const getCAs = systemTls.getCACertificates?.bind(systemTls);
    const ca = getCAs ? [...getCAs("default"), ...getCAs("system")] : undefined;
    productionAgent = new HttpsAgent({
      keepAlive: true,
      rejectUnauthorized: true,
      ca,
    });
  }
  return productionAgent;
}
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export async function platformFetch(input: string, init: RequestInit = {}): Promise<Response> {
  let url = new URL(input);
  if (url.origin !== testOrigin && url.origin !== productionOrigin) return fetch(input, init);
  const headers = new Headers(init.headers);
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  for (let redirects = 0; ; redirects++) {
    const agent = directAgent(url.origin);
    const options = { ...init, method, body, headers, redirect: "manual" } satisfies RequestInit;
    const response = agent ? await directFetch(url, agent, options) : await fetch(url.href, options);
    if (!redirectStatuses.has(response.status) || init.redirect === "manual") return response;

    const location = response.headers.get("location");
    if (!location && init.redirect !== "error") return response;
    await response.body?.cancel();
    if (init.redirect === "error" || !location || redirects === 19) {
      throw new Error("研枢请求重定向失败");
    }

    const next = new URL(location, url);
    if (!["http:", "https:"].includes(next.protocol) || next.username || next.password) {
      throw new Error("研枢请求重定向地址无效");
    }
    if ((response.status === 303 && method !== "HEAD") ||
        ((response.status === 301 || response.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      for (const name of ["content-length", "content-type", "content-encoding", "content-language", "content-location"]) {
        headers.delete(name);
      }
    }
    if (next.origin !== url.origin) {
      if (body != null) throw new Error("研枢请求不能跨地址转发请求体");
      for (const name of ["authorization", "proxy-authorization", "cookie", "host"]) headers.delete(name);
    }
    url = next;
  }
}

function directFetch(url: URL, agent: HttpAgent, init: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    init.signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.delete("proxy-authorization");
    let body: string | Uint8Array | undefined;
    if (typeof init.body === "string" || init.body instanceof Uint8Array) {
      body = init.body;
      headers.set("content-length", String(Buffer.byteLength(body)));
    } else if (init.body != null) {
      throw new TypeError("研枢直连请求体必须为字符串或二进制数据");
    }
    if (!headers.has("accept-encoding")) headers.set("accept-encoding", "identity");

    // Construct the Node request directly to avoid the extension host's fetch and request wrappers.
    const requestHeaders: Record<string, string> = {};
    headers.forEach((value, name) => { requestHeaders[name] = value; });
    const request = new ClientRequest({
      protocol: url.protocol, hostname: url.hostname, port: url.port, path: url.pathname + url.search,
      agent, method: init.method, headers: requestHeaders, signal: init.signal ?? undefined,
    });
    request.once("error", error => reject(init.signal?.aborted ? init.signal.reason : error));
    request.once("response", incoming => {
      try {
        const status = incoming.statusCode ?? 0;
        const options = { status, statusText: incoming.statusMessage };
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        }
        if (init.method === "HEAD" || status === 204 || status === 205 || status === 304) {
          incoming.resume();
          resolve(new Response(null, { ...options, headers: responseHeaders }));
          return;
        }

        const encoding = responseHeaders.get("content-encoding");
        const decoder = encoding === "gzip" ? createGunzip()
          : encoding === "br" ? createBrotliDecompress()
          : encoding === "deflate" ? createInflate()
          : undefined;
        if (decoder) {
          incoming.once("error", error => decoder.destroy(error));
          decoder.once("close", () => incoming.destroy());
          incoming.pipe(decoder);
        }
        const stream = Readable.toWeb(decoder ?? incoming) as unknown as ReadableStream<Uint8Array>;
        resolve(new Response(stream, { ...options, headers: responseHeaders }));
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    request.end(body);
  });
}
