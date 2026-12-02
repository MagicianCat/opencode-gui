import { render } from "solid-js/web";
import App, { type PanelTransport } from "./App";
import { vscode } from "./utils/vscode";
import "./App.css";
const transport: PanelTransport = {
  post: message => vscode.postMessage(message),
  subscribe(listener) {
    const receive = (event: MessageEvent<unknown>) => listener(event.data);
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  },
};
render(() => <App transport={transport} />, document.getElementById("root")!);
