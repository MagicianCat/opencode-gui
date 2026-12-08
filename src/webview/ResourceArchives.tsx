import { For, Show } from "solid-js";
import type { ArchiveResource, WebviewMessage } from "../shared/messages";

export function ResourceArchives(props: {
  post: (message: WebviewMessage) => void; disabled?: boolean;
  title: string; items: ArchiveResource[]; runKey?: string; expanded: boolean; onToggle: () => void;
}) {
  return <Show when={props.runKey && props.items.length}>
    <section class="wiki-downloads" aria-label={props.title}>
      <div class="wiki-downloads-head">
        <button class="resource-fold-toggle" aria-expanded={props.expanded} onClick={props.onToggle}>
          <span aria-hidden="true">{props.expanded ? "▾" : "▸"}</span>
          <strong>{props.title}（{props.items.length}）</strong>
        </button>
      </div>
      <Show when={props.expanded}>
        <For each={props.items}>{item => <div class="wiki-download-row">
          <span>{item.title}</span>
          <button class="primary compact" disabled={props.disabled} onClick={() => {
            if (props.runKey) props.post({ type: "use-resource-archive", runKey: props.runKey, itemId: item.itemId });
          }}>{item.type === "ASDM-TOOL" || item.type === "RULES" ? "一键安装" : "下载"}</button>
        </div>}</For>
        <Show when={props.items.length > 1 && props.items.length <= 20 && props.items.every(item => item.type === "DOCUMENT")}>
          <button class="primary compact" disabled={props.disabled} onClick={() => {
            if (props.runKey) props.post({ type: "download-resource-wikis", runKey: props.runKey, itemIds: props.items.map(item => item.itemId) });
          }}>下载全部 Wiki</button>
        </Show>
      </Show>
    </section>
  </Show>;
}
