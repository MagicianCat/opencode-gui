import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = path.join(root, "desktop");
const { name, version, type, exports } = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"));
const output = path.join(root, "release", "desktop");
const directory = path.join(output, `${name}-${version}`);
const entry = "dist/gui-experimental.cjs";
const bundle = await readFile(path.join(desktop, entry));
const source = bundle.toString("utf8");

if (/require\(["']vscode["']\)|acquireVsCodeApi|\/telemetry\//.test(source)) {
  throw new Error("Desktop bundle contains a legacy host or telemetry reference");
}

await mkdir(path.join(directory, "dist"), { recursive: true });
await writeFile(path.join(directory, "package.json"), JSON.stringify({
  name, version, type, exports, license: "MIT", files: [entry, "README.md", "LICENSE.md"],
}, null, 2) + "\n");
await writeFile(path.join(directory, entry), bundle);
await copyFile(path.join(desktop, "README.md"), path.join(directory, "README.md"));
await copyFile(path.join(root, "LICENSE.md"), path.join(directory, "LICENSE.md"));

const result = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd: directory, encoding: "utf8" }));
const filename = result[0].filename;
const digest = createHash("sha256").update(await readFile(path.join(output, filename))).digest("hex");
await writeFile(path.join(output, `${filename}.sha256`), `${digest}  ${filename}\n`);
console.log(path.join(output, filename));
console.log(`SHA-256 ${digest}`);
