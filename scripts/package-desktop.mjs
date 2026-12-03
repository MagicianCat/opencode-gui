import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktop = path.join(root, "desktop");
const { name, version, type, exports } = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"));
const windows = process.argv.includes("--windows");
const output = path.join(root, "release", windows ? "windows" : "desktop");
const directory = path.join(output, `${name}-${version}`);
const entries = [...new Set(Object.values(exports))].map(entry => entry.replace(/^\.\//, ""));
await mkdir(path.join(directory, "dist"), { recursive: true });
const artifacts = (await readdir(path.join(desktop, "dist"))).filter(file => /\.(?:cjs|js)$/.test(file));
const files = artifacts.map(file => `dist/${file}`);
if (!entries.every(entry => files.includes(entry))) throw new Error("缺少 OpenCode 插件入口");
for (const file of files) {
  const bundle = await readFile(path.join(desktop, file));
  const source = bundle.toString("utf8");
  if (/require\(["']vscode["']\)|acquireVsCodeApi/.test(source) ||
      (file !== "dist/gui-experimental.cjs" && (/\/telemetry\//.test(source) || /from\s*["']electron["']|require\(["']electron["']\)/.test(source)))) {
    throw new Error(`发行包包含不允许的宿主或遥测依赖：${file}`);
  }
  await writeFile(path.join(directory, file), bundle);
}
await writeFile(path.join(directory, "package.json"), JSON.stringify({
  name, version, type, exports, license: "MIT", files: [...files, "README.md", "LICENSE.md"],
}, null, 2) + "\n");
await copyFile(path.join(desktop, "README.md"), path.join(directory, "README.md"));
await copyFile(path.join(root, "LICENSE.md"), path.join(directory, "LICENSE.md"));

let filename;
if (windows) {
  filename = `${name}-${version}-windows.zip`;
  const archive = path.join(output, filename);
  const temporary = path.join(output, `.${name}-${process.pid}.zip`);
  const members = ["package.json", "README.md", "LICENSE.md", ...files];
  try {
    if (process.platform === "win32") {
      execFileSync("tar.exe", ["-a", "-cf", temporary, ...members], { cwd: directory });
    } else {
      execFileSync("zip", ["-q", temporary, ...members], { cwd: directory });
    }
    await rename(temporary, archive);
  } finally {
    await rm(temporary, { force: true });
  }
} else {
  const result = JSON.parse(execFileSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", output], { cwd: directory, encoding: "utf8" }));
  filename = result[0].filename;
}
const digest = createHash("sha256").update(await readFile(path.join(output, filename))).digest("hex");
await writeFile(path.join(output, `${filename}.sha256`), `${digest}  ${filename}\n`);
console.log(path.join(output, filename));
console.log(`SHA-256 ${digest}`);
