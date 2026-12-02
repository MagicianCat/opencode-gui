import { Ipc } from "@opencode/plugin/gui";
import { Schema } from "effect";

export const pluginId = "yantu-assistant-opencode-desktop";
export const maxDispatch = 32_768;
export const maxSnapshot = 1_000_000;
export const Settings = Schema.Struct({ apiBaseUrl: Schema.String, webBaseUrl: Schema.String });
export const Bridge = Ipc.define({
  id: `${pluginId}.bridge`,
  state: Schema.String,
  methods: {
    bind: { input: Schema.Struct({ serverId: Schema.String, sessionId: Schema.String, instance: Schema.String }), output: Schema.Boolean },
    unbind: { input: Schema.String },
    dispatch: { input: Schema.String },
    settings: { output: Schema.Struct({ values: Settings, defaults: Settings, secure: Schema.Boolean, host: Schema.String }) },
    configure: { input: Settings },
  },
  events: { message: Schema.String, configurationChanged: Schema.Boolean },
});
