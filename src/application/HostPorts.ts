import type { HostMessage } from "../shared/messages";

export interface Choice { label: string; description: string; value: string }

export interface HostPorts {
  asdmRegistry?(refresh: boolean): Promise<{
    manifestVersion: number;
    registration: string;
    errorCode?: string;
    externalCommands: readonly string[];
    actions: ReadonlyArray<{ readonly actionPath: string; readonly preferred: string; readonly reason: string }>;
  }>;
  post(message: HostMessage): void;
  log: { info(message: string): void; error(message: string): void };
  getSession(): string | undefined;
  setSession(key?: string): PromiseLike<void>;
  webBaseUrl(): string;
  openExternal(url: string): PromiseLike<unknown>;
  confirm(title: string, detail: string | undefined, action: string): PromiseLike<boolean>;
  choose(items: Choice[], title: string): PromiseLike<Choice | undefined>;
  projectRoot(): string | undefined;
  chooseProjectRoot(resource: string): PromiseLike<string | undefined>;
  saveFile(filename: string, extension: "md" | "zip"): PromiseLike<string | undefined>;
  writeFile(file: string, bytes: Buffer): PromiseLike<void>;
  withWriteLock<T>(directory: string, operation: () => Promise<T>): Promise<T>;
}
