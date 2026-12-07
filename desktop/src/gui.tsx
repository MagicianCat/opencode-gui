import { Command, MenuItem, Panel, Plugin, SettingsPage, Style, type SessionRef } from "@opencode/plugin/gui";
import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import App, { type PanelTransport } from "../../src/webview/App";
import { version } from "../package.json";
import appCss from "../../src/webview/App.css?raw";
import { Bridge, maxSnapshot } from "./contract";
import { main } from "./main";

function decode(raw: string, listener: (value: unknown) => void): void {
  if (!raw || raw.length > maxSnapshot) return;
  let decoded: unknown;
  try { decoded = JSON.parse(raw); } catch { return; }
  listener(decoded);
}

export default Plugin.define({
  main,
  setup(ctx) {
    const bridge = ctx.main(Bridge);
    const [generation, setGeneration] = createSignal(0);
    bridge.on("configurationChanged", () => setGeneration(value => value + 1));

    const open = () => {
      const session = ctx.sessions.current();
      if (session) ctx.layout.open(`${ctx.id}:main`, session);
    };
    ctx.add(Command, () => ({
      id: "open", title: "打开研枢·研发助手", enabled: !!ctx.sessions.current(), run: open,
    }));
    ctx.add(MenuItem, {
      id: "open", menu: "session.panel", title: "研枢·研发助手", icon: "folder", run: open,
    });
    ctx.add(Style, `
      .yantu-panel { height: 100%; min-height: 0; position: relative; overflow: hidden; }
      .yantu-panel[data-mode="light"] { color-scheme: light; }
      .yantu-panel[data-mode="dark"] { color-scheme: dark; }
      @scope (.yantu-panel) {
        ${appCss.replace(/:root|\bbody\b(?=\s*\{)/g, ":scope").replace(/height: ?100vh/g, "height: 100%")}
        .history { max-height: 60%; }
        .yantu-settings { display:grid; gap:12px; padding:16px; overflow:auto; height:100%; }
        .yantu-settings label { display:grid; gap:4px; }
        .yantu-settings input { padding:6px; border:1px solid var(--input-border); border-radius:4px; }
      }`);

    const Chat = (props: { session: SessionRef }) => {
      const mounted = new AbortController();
      const signal = AbortSignal.any([ctx.signal, mounted.signal]);
      const binding = { serverId: props.session.server.id, sessionId: props.session.id, instance: crypto.randomUUID() };
      onCleanup(() => {
        mounted.abort();
        void bridge.unbind(binding.instance, { signal: ctx.signal }).catch(() => {});
      });
      const [bindState, setBindState] = createSignal<"loading" | "local" | "restricted" | "error">("loading");
      const bound = bridge.bind(binding, { signal });
      void bound.then(local => { if (!signal.aborted) setBindState(local ? "local" : "restricted"); })
        .catch(() => { if (!signal.aborted) setBindState("error"); });
      let listener: ((message: unknown) => void) | undefined;
      const transport: PanelTransport = {
        post(message) {
          void bound.then(() => bridge.dispatch(JSON.stringify({ instance: binding.instance, message }), { signal })).catch(() => {
            if (!signal.aborted) {
              listener?.({ type: "state", authenticated: false, osType: "MACOS", sessions: [], messages: [],
                recommendations: [], running: false, connection: "closed", error: "研枢·研发助手主进程暂不可用。请重新打开面板。" });
            }
          });
        },
        subscribe(receive) {
          listener = receive;
          createEffect(() => {
            const value = bridge.state();
            if (value) decode(value, receive);
          });
          const unsubscribe = bridge.on("message", raw => decode(raw, receive));
          return () => { listener = undefined; void unsubscribe(); };
        },
      };
      return <Show when={bindState() === "local" || bindState() === "restricted"} fallback={
        <p role="status">{bindState() === "loading" ? "正在连接研枢·研发助手…" : "研枢·研发助手主进程暂不可用。请重新打开面板。"}</p>
      }>
        <App transport={transport} interceptLinks projectRestricted={bindState() === "restricted"} />
      </Show>;
    };

    const SettingsView = () => {
      const [settings, setSettings] = createSignal<Awaited<ReturnType<typeof bridge.settings>>>();
      const [api, setApi] = createSignal("");
      const [web, setWeb] = createSignal("");
      const [error, setError] = createSignal("");
      const [busy, setBusy] = createSignal(false);
      const report = (failure: unknown) => setError(failure instanceof Error ? failure.message : "主进程不可用");
      const load = async () => {
        const current = await bridge.settings({ signal: ctx.signal });
        setSettings(current);
        setApi(current.values.apiBaseUrl);
        setWeb(current.values.webBaseUrl);
      };
      void load().catch(report);
      const save = async () => {
        if (busy()) return;
        setBusy(true);
        setError("");
        try {
          await bridge.configure({ apiBaseUrl: api().trim(), webBaseUrl: web().trim() }, { signal: ctx.signal });
          await load();
        } catch (failure) { report(failure); }
        finally { setBusy(false); }
      };
      return <section class="yantu-panel" data-mode={ctx.appearance.mode()}>
        <form class="yantu-settings" onSubmit={event => { event.preventDefault(); void save(); }}>
          <h2>研枢·研发助手</h2>
          <label>API 地址<input required type="url" value={api()} onInput={event => setApi(event.currentTarget.value)} /></label>
          <label>网页地址<input required type="url" value={web()} onInput={event => setWeb(event.currentTarget.value)} /></label>
          <div>
            <button type="submit" disabled={busy() || !settings()}>保存</button>
            <button type="button" disabled={busy() || !settings()} onClick={() => {
              const defaults = settings()?.defaults;
              if (defaults) { setApi(defaults.apiBaseUrl); setWeb(defaults.webBaseUrl); }
            }}>恢复默认值</button>
          </div>
          <Show when={settings()}>{current => <p>插件 {version} · Desktop {current().host} · {current().secure ? "安全凭据存储可用" : "每次重启需重新登录"}</p>}</Show>
          <Show when={error()}><p role="alert">{error()}</p></Show>
        </form>
      </section>;
    };

    ctx.add(SettingsPage, { id: "settings", title: "研枢·研发助手", icon: "folder", render: () => <SettingsView /> });
    ctx.add(Panel, {
      id: "main",
      region: "side",
      width: 440,
      list: input => input.open.includes("main") ? [{ id: "main", title: "研枢·研发助手", closable: "hover" }] : [],
      render: props => <div class="yantu-panel" data-mode={ctx.appearance.mode()}>
        <Show keyed when={ctx.sessions.current()?.key === props.session.key ? `${props.session.key}:${generation()}` : undefined}>
          {key => key && <Chat session={props.session} />}
        </Show>
      </div>,
    });
  },
});
