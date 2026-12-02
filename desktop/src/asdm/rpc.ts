import { Rpc } from "@opencode/plugin/rpc";

const text = { type: "string" } as const;
const row = {
  type: "object", additionalProperties: false,
  required: ["actionPath", "fullName", "shortName", "names", "preferred", "reason"],
  properties: { actionPath: text, fullName: text, shortName: text, preferred: text, reason: text,
    names: { type: "array", items: text } },
} as const;
const method = {
  input: { type: "object", additionalProperties: false }, errors: {},
  output: {
    type: "object", additionalProperties: false,
    required: ["protocolVersion", "directory", "manifestVersion", "revision", "manifestDigest", "registration", "errorCode", "actions", "externalCommands"],
    properties: {
      protocolVersion: { type: "number" }, directory: text, manifestVersion: { type: "number" },
      revision: { type: "number" }, manifestDigest: text, registration: text, errorCode: text,
      externalCommands: { type: "array", items: text },
      actions: { type: "array", items: row },
    },
  },
} as const;
export const AsdmRpc = Rpc.define({
  id: "yantu.asdm", events: {}, methods: { status: method, refresh: method },
} as const);
