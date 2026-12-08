import { ResourceArchives } from "./ResourceArchives";
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { Streamdown } from "./lib/streamdown";
import { WikiDownloads, citedWikiDocuments } from "./WikiDownloads";
import { AsdmDownloads, citedAsdmTools } from "./AsdmDownloads";
import { parseHostMessage, type HostMessage, type WebviewMessage } from "../shared/messages";

const initial: Extract<HostMessage, { type: "state" }> = { type: "state", authenticated: false, osType: "MACOS", sessions: [], messages: [], recommendations: [], skillUpdates: [], updatesChecking: false, updatesInstalling: false, running: false, connection: "idle" };
const thinkingMessages = ["正在理解你的问题…", "正在分析相关上下文…", "正在检索相关信息…", "正在组织回答…"];
const exampleQuestions = [
  "帮我查找投监项目组的全部上下文",
  "保险核心项目组有哪些 Skill？",
  "我想安装年金项目组的 ASDM 工具",
  "我是后端开发工程师，有哪些适合我的 Skill？",
  "这个 Skill 在实际开发中该如何使用？",
  "公司有哪些关于接口设计的技术规范？",
  "帮我查找 FDE 相关的实践经验",
];

export interface PanelTransport {
  post(message: WebviewMessage): void;
  subscribe(listener: (message: unknown) => void): () => void;
}

export default function App(props: { transport: PanelTransport; projectRestricted?: boolean; interceptLinks?: boolean }) {
  const [wikiTitles, setWikiTitles] = createSignal<Record<number, string>>({});
  const [asdmTitles, setAsdmTitles] = createSignal<Record<number, string>>({});
  const [state, setState] = createSignal(initial); const [input, setInput] = createSignal(""); const [historyOpen, setHistoryOpen] = createSignal(false); const [locallySubmitted, setLocallySubmitted] = createSignal(false); const [thinkingIndex, setThinkingIndex] = createSignal(0); const [selectedUpdateKeys, setSelectedUpdateKeys] = createSignal<string[]>([]); let scroll!: HTMLDivElement; let activeTurnEnd: HTMLElement | undefined; let followOutput = true; let lastSessionKey: string | undefined;
  const [notice, setNotice] = createSignal<{ level: string; message: string }>();
  const [freshRunKeys, setFreshRunKeys] = createSignal<string[]>([]);
  const [folds, setFolds] = createSignal<Record<string, boolean>>({});
  let pendingFreshPreviousRunKey: string | undefined;
  let pendingFresh = false;
  const awaitingAssistantText = () => { const messages = state().messages; let lastUserIndex = -1; for (let index = messages.length - 1; index >= 0; index -= 1) { if (messages[index]?.role === "user") { lastUserIndex = index; break; } } return lastUserIndex >= 0 && !messages.slice(lastUserIndex + 1).some(message => message.role === "assistant" && message.content.trim().length > 0); };
  const showThinking = () => locallySubmitted() || (state().running && awaitingAssistantText());
  const recommendationGroups = createMemo(() => { const groups = new Map<string, typeof initial.recommendations>(); for (const item of state().recommendations) { const runKey = item.runKey ?? state().currentRunKey; if (!runKey) continue; groups.set(runKey, [...(groups.get(runKey) ?? []), item]); } return [...groups].map(([runKey, items]) => ({ runKey, items })); });
  const archiveTypes = { wiki: "DOCUMENT", asdm: "ASDM-TOOL", rules: "RULES", context: "CONTEXT" } as const;
  const archives = (message: (typeof initial.messages)[number], group: keyof typeof archiveTypes) =>
    (message.archiveResources ?? []).filter(item => item.type === archiveTypes[group]);
  const resourceIds = createMemo(() => [
    ...state().messages.filter(message => message.role === "assistant").flatMap(message => [
      ...(archives(message, "wiki").length || citedWikiDocuments(message.content).length ? [`wiki:${message.id}`] : []),
      ...(archives(message, "context").length ? [`context:${message.id}`] : []),
      ...(archives(message, "rules").length ? [`rules:${message.id}`] : []),
      ...(archives(message, "asdm").length || citedAsdmTools(message.content).length ? [`asdm:${message.id}`] : []),
    ]),
    ...recommendationGroups().flatMap(group => [`skills:${group.runKey}`, ...group.items.map(skill => `skill:${group.runKey}:${skill.skillKey}`)]),
  ]);
  const resourceRunKey = (id: string) => /^(wiki|asdm|context|rules):/.test(id) ? state().messages.find(message => message.id === id.slice(id.indexOf(":") + 1))?.runKey : id.split(":")[1];
  const isOpen = (id: string) => folds()[id] ?? freshRunKeys().includes(resourceRunKey(id) ?? "");
  const toggleFold = (id: string) => setFolds(current => ({ ...current, [id]: !isOpen(id) }));
  const toggleAllResources = () => { const open = !resourceIds().some(isOpen); setFolds(current => ({ ...current, ...Object.fromEntries(resourceIds().map(id => [id, open])) })); };
  const receive = (data: unknown) => { const message = parseHostMessage(data); if (!message) return; if (message.type === "state") { if (message.currentSessionKey !== lastSessionKey) { followOutput = true; lastSessionKey = message.currentSessionKey; setFolds({}); setFreshRunKeys([]); } if (pendingFresh && message.running && message.currentRunKey && message.currentRunKey !== pendingFreshPreviousRunKey) { setFreshRunKeys(keys => [...keys, message.currentRunKey!]); pendingFresh = false; } if (message.error) pendingFresh = false; setState(message); if (message.running || message.error) setLocallySubmitted(false); } else if (message.type === "notice") setNotice(message); else if (message.type === "wiki-metadata") setWikiTitles(current => ({ ...current, [message.documentId]: message.title })); else if (message.type === "asdm-metadata") setAsdmTitles(current => ({ ...current, [message.assetId]: message.title })); };
  const updateFollowOutput = () => { if (!scroll) return; if ((showThinking() || state().running) && activeTurnEnd?.isConnected) { const viewport = scroll.getBoundingClientRect(); const target = activeTurnEnd.getBoundingClientRect(); followOutput = target.bottom - viewport.bottom <= 48 && target.bottom >= viewport.top; return; } followOutput = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight <= 48; };
  const thinkingTimer = window.setInterval(() => setThinkingIndex(index => (index + 1) % thinkingMessages.length), 1600);
  const unsubscribe = props.transport.subscribe(receive); onCleanup(() => { unsubscribe(); window.clearInterval(thinkingTimer); }); createEffect(() => { state().messages.length; state().messages.at(-1)?.content.length; const active = showThinking() || state().running; queueMicrotask(() => { if (!followOutput || !scroll) return; if (active && activeTurnEnd?.isConnected) { activeTurnEnd.scrollIntoView({ block: "end", behavior: "smooth" }); return; } scroll.scrollTo({ top: scroll.scrollHeight, behavior: "smooth" }); }); });
  let updateSignature = "";
  createEffect(() => { const signature = state().skillUpdates.map(item => `${item.skillKey}:${item.localVersion}:${item.latestVersion}:${item.scopes.join(",")}`).join("|"); if (signature !== updateSignature) { updateSignature = signature; setSelectedUpdateKeys(state().skillUpdates.map(item => item.skillKey)); } });
  props.transport.post({ type: "ready" });
  const submitMessage = (content: string) => { const value = content.trim(); if (!value || state().running || locallySubmitted()) return; followOutput = true; setLocallySubmitted(true); setThinkingIndex(0); pendingFresh = true; pendingFreshPreviousRunKey = state().currentRunKey; props.transport.post({ type: "send-message", content: value }); setInput(""); };
  const send = () => submitMessage(input());
  return <main class="shell" onClick={event => {
    if (!props.interceptLinks || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>("a[href]");
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute("href");
    if (href && !href.startsWith("#")) props.transport.post({ type: "open-detail", detailPath: href });
  }}>
    <header class="topbar"><strong>研枢·研发助手</strong><div><button class="icon" title="历史会话" onClick={() => setHistoryOpen(!historyOpen())}>☰</button><Show when={state().authenticated}><button class="icon" title="新对话" onClick={() => props.transport.post({ type: "new-session" })}>＋</button></Show></div></header>
    <Show when={props.projectRestricted}><div class="panel" role="status">当前会话无法验证为本机项目。Skill 仅可安装到本机用户目录。</div></Show>
    <Show when={state().asdmRegistration === "migration"}><section class="panel">
      旧版 ASDM 命令待迁移 <button disabled={!!state().operation} onClick={() => props.transport.post({ type: "migrate-asdm" })}>升级 ASDM 命令</button>
    </section></Show>
    <Show when={state().asdmRegistration === "pending" || state().asdmRegistration === "conflict"}><section class="panel">
      {state().asdmRegistration === "pending" ? "ASDM 命令未就绪" : "部分 ASDM 命令不可用"}
      <button disabled={!!state().operation} onClick={() => props.transport.post({ type: "refresh-asdm" })}>刷新命令</button>
    </section></Show>
    <Show when={state().authenticated} fallback={<section class="login"><div class="logo">研</div><h2>连接研发助手平台</h2><p>使用飞书账号在浏览器中安全登录。扩展不会向对话页面暴露凭证。</p><Show when={state().loginPending} fallback={<button class="primary" onClick={() => props.transport.post({ type: "login" })}>登录研枢·研发助手</button>}><Show when={state().userCode} fallback={<p class="muted" role="status">正在连接登录服务…</p>}><p class="device-label">请在浏览器核对设备码</p><div class="device-code" aria-label="设备码">{state().userCode}</div><p class="muted">正在等待授权…</p></Show></Show><Show when={state().error}><p class="error">{state().error}</p></Show></section>}>
      <Show when={historyOpen()}><aside class="history"><div class="history-title">历史会话</div><For each={state().sessions}>{session => <div class={`session ${session.sessionKey === state().currentSessionKey ? "active" : ""}`}><button onClick={() => { props.transport.post({ type: "select-session", sessionKey: session.sessionKey }); setHistoryOpen(false); }}>{session.title}</button><button class="delete" title="删除" onClick={() => props.transport.post({ type: "delete-session", sessionKey: session.sessionKey })}>×</button></div>}</For><Show when={!state().sessions.length}><p class="muted">暂无历史对话</p></Show><button class="link" onClick={() => props.transport.post({ type: "logout" })}>退出登录</button></aside></Show>
      <div class="messages" ref={scroll} onScroll={updateFollowOutput}><Show when={!state().messages.length && !showThinking()}><section class="welcome"><div class="welcome-intro">
        <h2>你好，我是研枢·研发助手，你的研发知识与工具伙伴。</h2>
        <p>我可以帮你查找项目上下文、推荐研发 Skill、获取 ASDM 工具，以及解答研发过程中的知识与技术问题。</p>
        <h3>试着这样问我：</h3>
        <ul class="welcome-questions"><For each={exampleQuestions}>{question =>
          <li><button type="button" onClick={() => submitMessage(question)}>{question}</button></li>
        }</For></ul>
        <p>你可以随时针对查询结果继续追问，获取更贴合实际研发场景的解答。</p>
        <p><strong>从一个问题开始，让研发更高效。</strong></p>
      </div><Show when={state().updatesChecking}><div class="update-checking" role="status">正在检查本地 Skill 更新…</div></Show><Show when={!state().updatesChecking && state().skillUpdates.length}><section class="skill-update-card"><div class="skill-update-card__head"><div><strong>发现可更新的 Skill</strong><small>平台已发布新版本，请选择要更新的项目</small></div><span class="skill-update-card__count">{state().skillUpdates.length}</span></div><div class="skill-update-list"><For each={state().skillUpdates}>{item => <label class="skill-update-row"><input type="checkbox" checked={selectedUpdateKeys().includes(item.skillKey)} onChange={event => setSelectedUpdateKeys(keys => event.currentTarget.checked ? [...new Set([...keys, item.skillKey])] : keys.filter(key => key !== item.skillKey))} /><span class="skill-update-copy"><strong>{item.name ?? item.skillKey}</strong><small>{item.localVersion} → {item.latestVersion}</small></span><span class="skill-update-scopes">{item.scopes.map(scope => <span class="scope-tag">{scope === "project" ? "项目" : "全局"}</span>)}</span></label>}</For></div><div class="skill-update-actions"><button class="link" onClick={() => props.transport.post({ type: "dismiss-updates" })}>稍后</button><button class="primary compact" disabled={!selectedUpdateKeys().length || !!state().operation} onClick={() => props.transport.post({ type: "install-updates", skillKeys: selectedUpdateKeys() })}>{state().updatesInstalling ? "更新中…" : `更新所选（${selectedUpdateKeys().length}）`}</button></div></section></Show><Show when={!state().updatesChecking && state().updateError}><div class="update-error">{state().updateError}<button class="link" onClick={() => props.transport.post({ type: "retry-updates" })}>重试</button></div></Show></section></Show>
        <Show when={resourceIds().length}><div class="resource-toolbar"><span>推荐资源</span><button onClick={toggleAllResources}>{resourceIds().some(isOpen) ? "全部收起" : "全部展开"}</button></div></Show>
        <For each={state().messages}>{message => <article ref={element => { activeTurnEnd = element; }} class={`message ${message.role}`}><div class="role">{message.role === "user" ? "你" : "研枢·研发助手"}</div><div class="content">{message.role === "assistant" ? <Streamdown mode={state().running ? "streaming" : "static"}>{message.content}</Streamdown> : message.content}</div><Show when={message.role === "assistant"}><Show when={archives(message, "wiki").length} fallback={<WikiDownloads post={props.transport.post} titles={wikiTitles()} disabled={!!state().operation} content={message.content} expanded={isOpen(`wiki:${message.id}`)} onToggle={() => toggleFold(`wiki:${message.id}`)} />}><ResourceArchives title="引用的 Wiki 文档" items={archives(message, "wiki")} runKey={message.runKey} post={props.transport.post} disabled={!!state().operation} expanded={isOpen(`wiki:${message.id}`)} onToggle={() => toggleFold(`wiki:${message.id}`)} /></Show>
          <ResourceArchives title="上下文" items={archives(message, "context")} runKey={message.runKey} post={props.transport.post} disabled={!!state().operation} expanded={isOpen(`context:${message.id}`)} onToggle={() => toggleFold(`context:${message.id}`)} />
          <ResourceArchives title="规约" items={archives(message, "rules")} runKey={message.runKey} post={props.transport.post} disabled={!!state().operation || props.projectRestricted} expanded={isOpen(`rules:${message.id}`)} onToggle={() => toggleFold(`rules:${message.id}`)} />
          <Show when={archives(message, "asdm").length} fallback={<AsdmDownloads post={props.transport.post} titles={asdmTitles()} content={message.content} assets={state().asdmAssets} disabled={!!state().operation} expanded={isOpen(`asdm:${message.id}`)} onToggle={() => toggleFold(`asdm:${message.id}`)} />}><ResourceArchives title="ASDM 工具包" items={archives(message, "asdm")} runKey={message.runKey} post={props.transport.post} disabled={!!state().operation || props.projectRestricted} expanded={isOpen(`asdm:${message.id}`)} onToggle={() => toggleFold(`asdm:${message.id}`)} /></Show></Show></article>}</For>
        <Show when={showThinking()}><article ref={element => { activeTurnEnd = element; }} class="message assistant thinking" role="status" aria-live="polite" aria-atomic="true"><div class="role">研枢·研发助手</div><div class="content"><Show keyed when={thinkingMessages[thinkingIndex()]}>{text => <span class="thinking-copy">{text}</span>}</Show><span class="thinking-dots" aria-hidden="true"><i></i><i></i><i></i></span></div></article></Show>
        <For each={recommendationGroups()}>{group => <section class="recommendations"><button class="resource-fold-toggle resource-group-toggle" aria-expanded={isOpen(`skills:${group.runKey}`)} onClick={() => toggleFold(`skills:${group.runKey}`)}><span aria-hidden="true">{isOpen(`skills:${group.runKey}`) ? "▾" : "▸"}</span><strong>推荐 Skill（{group.items.length}）</strong></button><Show when={isOpen(`skills:${group.runKey}`)}><For each={group.items}>{skill => <article class="skill-card"><div class="skill-head"><button class="resource-fold-toggle" aria-expanded={isOpen(`skill:${group.runKey}:${skill.skillKey}`)} onClick={() => toggleFold(`skill:${group.runKey}:${skill.skillKey}`)}><span aria-hidden="true">{isOpen(`skill:${group.runKey}:${skill.skillKey}`) ? "▾" : "▸"}</span><strong>{skill.name ?? skill.skillKey}</strong></button><span class={`badge ${skill.status}`}>{label(skill.status)}</span></div><Show when={isOpen(`skill:${group.runKey}:${skill.skillKey}`)}><Show when={skill.version}><small>推荐版本 {skill.version}<Show when={skill.localVersion}> · 本地 {skill.localVersion}</Show></small></Show><p>{skill.reason ?? skill.description}</p><div class="actions"><Show when={skill.detailPath}><button onClick={() => props.transport.post({ type: "open-detail", detailPath: skill.detailPath! })}>详情</button></Show><Show when={skill.status === "missing" || skill.status === "update"}><button class="primary compact" disabled={!!state().operation} onClick={() => props.transport.post({ type: "install-skill", runKey: group.runKey, skillKey: skill.skillKey })}>安装</button></Show></div></Show></article>}</For><Show when={group.items.some(item => item.status === "missing" || item.status === "update")}><button class="primary install-all" disabled={!!state().operation} onClick={() => props.transport.post({ type: "install-all", runKey: group.runKey })}>安装本轮全部缺失项</button></Show></Show></section>}</For>
        <Show when={state().error}><div class="error panel">{state().error}
          <Show when={!state().running && [...state().messages].reverse().find(message => message.role === "user")}>{message =>
            <button onClick={() => submitMessage(message().content)}>重新提问</button>
          }</Show>
          <button onClick={() => props.transport.post({ type: "refresh" })}>刷新会话</button>
        </div></Show>
      </div>
      <Show when={state().cancelled && !state().running}><div class="cancelled-status" role="status">已停止生成</div></Show>
      <Show when={state().operation}><div class="panel" role="status">{state().operation}</div></Show>
      <Show when={notice()}>{item => <div class={`panel ${item().level === "error" ? "error" : ""}`} role="status">{item().message}<button class="link" onClick={() => setNotice(undefined)}>关闭</button></div>}</Show>
      <footer class="composer"><textarea value={input()} onInput={event => setInput(event.currentTarget.value)} onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); send(); } }} placeholder="向研枢·研发助手提问…" disabled={state().running}></textarea><Show when={state().running} fallback={<button class="send" disabled={!input().trim()} onClick={send}>发送</button>}><button class="send stop" onClick={() => props.transport.post({ type: "cancel-run" })}>停止</button></Show></footer>
    </Show>
  </main>;
}
function label(status: "project" | "global" | "update" | "missing"): string { return { project: "项目已安装", global: "全局已安装", update: "可更新", missing: "未安装" }[status]; }
