import type { OsType } from "../shared/messages";

export const OPEN_CODE_PLATFORM = "OPENCODE";

export function detectOs(): OsType {
  return process.platform === "win32" ? "WINDOWS" : process.platform === "darwin" ? "MACOS" : "LINUX";
}
