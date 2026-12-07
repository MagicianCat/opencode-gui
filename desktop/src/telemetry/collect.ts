import { accessedSkills, eventUuid } from "./skillAccess";
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import * as path from "node:path";
import { ProjectResolver } from "../../../src/telemetry/project/ProjectResolver";
import type { SessionBatch, MessageRow, ToolRow } from "./database";
import { snapshotMetrics } from "./diff";
import { actionPattern, requirementPattern } from "./evidence";

export type Route = "generations" | "skill-usage-events" | "command-usage-events";
export interface Event {
  id: string;
  route: Route;
  body: Record<string, unknown>;
}

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => value && typeof value === "object" ? value as Fields : {};
const string = (value: unknown, limit = 256) => typeof value === "string" && value.length && value.length <= limit ? value : undefined;
const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const timestamp = (value: unknown) => typeof value === "number" && value > 0 && value < 8.64e15 ? value : undefined;
const iso = (value: number) => new Date(value).toISOString();
const digest = (...parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function parse(value: string): Fields {
  try { return fields(JSON.parse(value)); } catch { return {}; }
}

function requirementFromFiles(tools: Fields[], directory: string) {
  const ids = new Set<string>();
  for (const tool of tools) {
    const state = fields(tool.state);
    if (state.status !== "completed" || !["write", "edit"].includes(String(tool.name))) continue;
    const input = fields(state.input);
    const filename = string(input.path ?? input.filePath, 4096);
    if (!filename) continue;
    const relative = path.relative(directory, path.resolve(directory, filename)).split(path.sep);
    const [asdm, workspace, kind, id] = relative;
    if (relative.length >= 5 && asdm === ".asdm" && workspace === "workspace" &&
      ["requirements", "features"].includes(kind) && requirementPattern.test(id)) ids.add(id);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

async function skillMarker(directory: string, invokedAt: number) {
  if (!path.isAbsolute(directory)) return;
  try {
    const resolved = await realpath(directory);
    const marker = path.join(resolved, ".yantu-platform-skill.json");
    if (await realpath(marker) !== marker || (await stat(marker)).size > 16384) return;
    const data = parse(await readFile(marker, "utf8"));
    const installedAt = Date.parse(String(data.installedAt));
    const skillKey = string(data.skillKey, 128);
    if (data.source !== "yantu-platform" || !skillKey) return;
    const verified = Number.isFinite(installedAt) && installedAt <= invokedAt;
    return {
      skillKey, skillVersionId: verified ? count(data.skillVersionId) || undefined : undefined,
      installationId: verified ? string(data.installationId, 64) : undefined,
    };
  } catch { /* local skill, missing marker or installation has changed */ }
}

export async function collect(batch: SessionBatch, since: number, installation: string, dataDir: string,
  clientVersion: string): Promise<Event[]> {
  const { session, messages, tools } = batch;
  const toolsByMessage = new Map<string, ToolRow[]>();
  for (const tool of tools) {
    const list = toolsByMessage.get(tool.message_id) ?? [];
    list.push(tool);
    toolsByMessage.set(tool.message_id, list);
  }
  const events: Event[] = [];
  let project: Awaited<ReturnType<ProjectResolver["resolve"]>> | undefined;
  for (let i = 0; i < messages.length;) {
    const user = messages[i++];
    if (user.type !== "user") continue;
    const start = i;
    while (i < messages.length && messages[i].type !== "user") i++;
    if (user.time_created < since) continue;
    const turn = messages.slice(start, i);
    const assistants = turn.filter(message => message.type === "assistant");
    const lastAssistant = assistants.at(-1);
    const last = parse(lastAssistant?.data ?? "");
    const error = fields(last.error);
    const idle = turn.find(row => row.type === "idle" && row.time_created >= (lastAssistant?.time_created ?? user.time_created));
    const completion = timestamp(fields(last.time).completed);
    const ended = completion ?? idle?.time_created;
    const outcome = idle && parse(idle.data).outcome;
    const aborted = /abort|cancel|interrupt/i.test(String(error.name ?? error.type ?? outcome ?? ""));
    const status = aborted ? "CANCELLED"
      : last.error || outcome === "failed" ? "FAILED"
        : ended && (last.finish === "stop" || outcome === "succeeded") ? "COMPLETED"
          : idle || i < messages.length ? "PARTIAL" : undefined;
    const end = ended ?? turn.at(-1)?.time_updated ?? user.time_created;
    const generationId = digest("OpenCode", session.id, user.id);
    const common = { generationId, clientSessionId: session.id, client: "OpenCode Desktop", clientVersion };
    const uniqueTools = new Map<string, ToolRow>();
    for (const assistant of assistants) {
      for (const tool of toolsByMessage.get(assistant.id) ?? []) {
        if (tool.call_id) uniqueTools.set(tool.call_id, tool);
      }
    }
    const toolData = [...uniqueTools.values()].map(row => parse(row.data));
    project ??= await new ProjectResolver(() => installation).resolve(session.worktree && session.worktree !== path.parse(session.worktree).root
      ? session.worktree : session.directory);
    const evidence = fields(fields(parse(user.data).metadata)["yantu.asdm"]);
    const commandName = string(evidence.commandName, 128);
    const action = string(evidence.actionPath, 4096);
    const toolsetName = action && actionPattern.exec(action)?.[1];
    if (evidence.version === 1 && action && toolsetName && commandName) {
      const id = digest(generationId, "asdm", action);
      const reqArgument = string(evidence.reqId);
      const argument = reqArgument && requirementPattern.test(reqArgument) ? reqArgument : undefined;
      const reqId = argument ?? requirementFromFiles(toolData, session.directory);
      // Report all OpenCode ASDM invocations in the platform's menu category.
      events.push({ id, route: "command-usage-events", body: {
        ...common, eventId: eventUuid(id), installationId: installation, commandName, toolsetName,
        asdmAssetId: count(evidence.asdmAssetId) || undefined, invokedAt: iso(user.time_created),
        commandVersion: string(evidence.commandVersion, 64),
        evidenceType: "STRUCTURED_COMMAND", projectKey: project.projectKey, reqId,
        reqIdSource: argument ? "ARGUMENT" : reqId ? "REQUEST_FILE_TREE" : undefined,
        triggerType: "MENU",
      } });
    }
    if (!status) continue;
    const invocationMetrics = [];
    const { usage, modelId, modelName, agentType } = usageFrom(assistants);
    const attributed = new Set<string>();
    const completed = [...uniqueTools].map(([callId, row]) => ({ callId, row, tool: parse(row.data) }))
      .filter(({ tool }) => fields(tool.state).status === "completed");
    for (const { callId, row, tool } of completed.sort((a, b) => Number(b.tool.name === "skill") - Number(a.tool.name === "skill"))) {
      const state = fields(tool.state);
      const metadata = fields(state.metadata);
      if ((tool.name === "shell" || tool.name === "bash") && typeof metadata.exit === "number" && metadata.exit !== 0) continue;
      const directory = string(metadata.directory, 4096);
      const native = tool.name === "skill";
      const directories = native ? (directory ? [directory] : [])
        : await accessedSkills(session.directory, session.worktree, tool.name, fields(state.input));
      const calledAt = timestamp(fields(state.time).start) ?? row.time_created;
      for (const candidate of directories) {
        const skill = await skillMarker(candidate, calledAt);
        if (!skill || (!native && attributed.has(skill.skillKey))) continue;
        attributed.add(skill.skillKey);
        const id = native ? digest(generationId, "skill", callId) : digest(generationId, "skill-access", skill.skillKey);
        const invokedAt = iso(calledAt);
        events.push({ id, route: "skill-usage-events", body: {
          ...common, ...skill, eventId: eventUuid(id), localDirectory: "REDACTED", invokedAt, agentType, model: modelName,
        } });
        invocationMetrics.push({ skillKey: skill.skillKey, skillVersionId: skill.skillVersionId, invokedAt });
      }
    }
    const snapshot = assistants.map(row => fields(parse(row.data).snapshot));
    const first = string(snapshot[0]?.start);
    const final = string(snapshot.at(-1)?.end);
    const code = first && final ? await snapshotMetrics(dataDir, session.project_id, session.directory, first, final) : undefined;
    events.push({ id: generationId, route: "generations", body: {
      generationId, sessionId: session.id, clientInstallationId: installation, ...project,
      startedAt: iso(user.time_created), endedAt: iso(Math.max(end, user.time_created)),
      durationMs: Math.max(0, end - user.time_created), durationSource: completion ? "ASSISTANT_COMPLETED" : idle ? "SESSION_IDLE" : undefined,
      status, captureQuality: "STRUCTURED", usage, modelId, modelName, ...code,
      toolCallCount: uniqueTools.size, toolFailureCount: toolData.filter(tool => fields(tool.state).status === "error").length,
      skillKeys: [...new Set(invocationMetrics.map(skill => skill.skillKey))], skillInvocations: invocationMetrics,
      observedStructured: true,
    } });
  }
  return events;
}

function usageFrom(assistants: MessageRow[]) {
  const values = assistants.map(message => parse(message.data)).filter(data => data.model !== undefined || data.modelID !== undefined || data.tokens !== undefined);
  const keys = ["inputTokens", "outputTokens", "thinkingTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;
  const totals: Record<string, number> = {};
  let complete = 0;
  const models = new Map<string, string>();
  const agents = new Set<string>();
  let lastTokens: number | undefined;
  let totalTokens = 0;
  for (const data of values) {
    const model = fields(data.model);
    const modelName = string(model.id ?? data.modelID, 128);
    const provider = string(model.providerID ?? data.providerID, 128);
    if (modelName) models.set([provider, modelName].filter(Boolean).join("/"), modelName);
    const agent = string(data.agent, 128);
    if (agent) agents.add(agent);
    const tokens = fields(data.tokens);
    const cache = fields(tokens.cache);
    const counts = [tokens.input, tokens.output, tokens.reasoning, cache.read, cache.write, tokens.total].map(count);
    const [input, output, reasoning, read, write, total] = counts;
    if (input !== undefined && output !== undefined && reasoning !== undefined && read !== undefined && write !== undefined) {
      complete++;
      lastTokens = total ?? input + output + reasoning + read + write;
      totalTokens += lastTokens;
    } else {
      lastTokens = total;
    }
    keys.forEach((key, index) => {
      const value = counts[index];
      if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
    });
  }
  const modelId = models.size === 1 ? string([...models.keys()][0], 128) : undefined;
  return {
    modelId, modelName: modelId && models.get(modelId), agentType: agents.size === 1 ? [...agents][0] : undefined,
    usage: {
      ...totals, totalTokens: complete > 0 ? totalTokens : undefined, modelCallCount: values.length, lastTokens, source: "STRUCTURED_REQUEST_USAGE",
      quality: !Object.keys(totals).length ? "UNAVAILABLE" : complete === values.length ? "EXACT" : "PARTIAL",
    },
  };
}
