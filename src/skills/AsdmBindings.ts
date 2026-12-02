import { normalized, type Descriptor, type DynamicManifest } from "./AsdmManifest";

const reserved = new Set([
  "init", "review", "automation", "goal", "new", "undo", "redo", "compact", "fork", "export",
  "open", "model", "speed", "agent", "connect", "reload", "mcp", "terminal", "btw",
]);

export interface Binding {
  name: string;
  actionPath: string;
  description: string;
}

export function actionsOf(manifest: DynamicManifest): Map<string, Descriptor> {
  return new Map(Object.values(manifest.assets).flatMap(asset => Object.entries(asset.commands))
    .sort(([left], [right]) => left.localeCompare(right)));
}

export function allocateCommands(manifest: DynamicManifest, external: Iterable<string> = [], unavailable = new Set<string>()) {
  const actions = actionsOf(manifest);
  const used = new Set([...reserved, ...[...external].map(normalized)]);
  const count = (field: "name" | "shortName") => {
    const counts = new Map<string, number>();
    for (const action of actions.values()) {
      const key = normalized(action[field]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const full = count("name");
  const short = count("shortName");
  const bindings: Binding[] = [];
  const status = [...actions].map(([actionPath, d]) => {
    const f = normalized(d.name);
    const s = normalized(d.shortName);
    const blocked = unavailable.has(actionPath) ? "ACTION_UNAVAILABLE" :
      full.get(f)! > 1 || used.has(f) ? "FULL_NAME_CONFLICT" : "";
    const shortBlocked = short.get(s)! > 1 || used.has(s) || full.has(s) || s.startsWith("asdm-");
    const names = blocked ? [] : shortBlocked ? [d.name] : [d.shortName, d.name];
    for (const name of names) bindings.push({ name, actionPath, description: d.description });
    return { actionPath, fullName: d.name, shortName: d.shortName, names, preferred: names[0] ?? "",
      reason: blocked || (shortBlocked ? "SHORT_NAME_CONFLICT" : "") };
  });
  if (bindings.length > 2000) throw new Error("项目 ASDM 动态命令超过 2,000 个");
  return { bindings, status };
}

export function requireUniqueFullNames(manifest: DynamicManifest): void {
  const names = new Set<string>();
  for (const desc of actionsOf(manifest).values()) {
    const name = normalized(desc.name);
    if (names.has(name)) throw new Error(`ASDM 完整命令重名：${desc.name}`);
    names.add(name);
  }
  allocateCommands(manifest);
}
