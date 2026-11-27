import os from "node:os";
import { openSync, closeSync, readFileSync, existsSync, readlinkSync, realpathSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { SpawnOptions } from "node:child_process";
import { NectarError } from "./errors.js";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  signal?: NodeJS.Signals | null;
}

export class CommandTimeout extends Error {
  constructor(
    readonly file: string,
    readonly timeoutMs: number,
  ) {
    super(`${file} timed out after ${timeoutMs}ms`);
  }
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  input?: string;
}

export function scrubbedEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allowed = ["PATH", "HOME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "TERM"];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allowed) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

export async function runCommand(file: string, args: string[], options: RunOptions = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const spawnOptions: SpawnOptions = {
      stdio: "pipe",
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    };
    const child = spawn(file, args, spawnOptions);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (timer !== undefined) clearTimeout(timer);
      if (timedOut) {
        reject(new CommandTimeout(file, options.timeoutMs ?? 0));
        return;
      }
      resolve({ exitCode: code ?? 1, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(), signal });
    });
    child.stdin?.once("error", reject);
    if (options.input !== undefined) child.stdin?.end(options.input);
    else child.stdin?.end();
  });
}

export async function runShell(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
): Promise<CommandResult> {
  const shell = process.env.SHELL ?? "/bin/sh";
  return runCommand(shell, ["-c", command], { cwd, env, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

function runtimeLauncher(): string {
  const built = fileURLToPath(new URL("./runtime-launcher.js", import.meta.url));
  return existsSync(built) ? built : fileURLToPath(new URL("../dist/runtime-launcher.js", import.meta.url));
}

export function spawnDetached(command: string, cwd: string, env: NodeJS.ProcessEnv, logFile: string): ProcessIdentity {
  const log = openSync(logFile, "a", 0o600);
  try {
    const shell = process.env.SHELL ?? "/bin/sh";
    const child = spawn(process.execPath, [runtimeLauncher(), shell, "-c", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    if (child.pid === undefined) throw new NectarError("E_CHECKOUT", `Could not start serve command '${command}'`);
    child.unref();
    const identity = readProcessIdentity(child.pid);
    return { pid: child.pid, pgid: child.pid, ...(identity?.pgid === child.pid ? { start_time: identity.start_time } : {}) };
  } finally {
    closeSync(log);
  }
}

export function spawnDetachedExecutable(
  file: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFile: string,
): ProcessIdentity {
  const log = openSync(logFile, "a", 0o600);
  try {
    const child = spawn(process.execPath, [runtimeLauncher(), file, ...args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    if (child.pid === undefined) throw new NectarError("E_CHECKOUT", `Could not start ${file}`);
    child.unref();
    const identity = readProcessIdentity(child.pid);
    return { pid: child.pid, pgid: child.pid, ...(identity?.pgid === child.pid ? { start_time: identity.start_time } : {}) };
  } finally {
    closeSync(log);
  }
}

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProcessIdentity {
  pid: number;
  pgid: number;
  start_time?: string;
}

export function readProcessIdentity(pid: number): { pgid: number; start_time: string } | undefined {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      const pgid = Number(fields[2]);
      const ticks = fields[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      if (!Number.isInteger(pgid) || pgid <= 1 || ticks === undefined || !/^\d+$/.test(ticks) || !boot) return undefined;
      return { pgid, start_time: `${boot}:${ticks}` };
    }
    const output = execFileSync("ps", ["-o", "pgid=", "-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, env: { ...process.env, LC_ALL: "C" } }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(output);
    if (match === null) return undefined;
    return { pgid: Number(match[1]), start_time: match[2]! };
  } catch {
    return undefined;
  }
}

export function readProcessCommand(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 1) return undefined;
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000, env: { ...process.env, LC_ALL: "C" } }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function legacyProcessIdentity(record: ProcessIdentity & { cmd: string }, worktree: string, earliest: number, daemonPid?: number): { start_time?: string; reason?: string } {
  try {
    const before = readProcessIdentity(record.pid);
    if (!pidAlive(record.pid) || record.pid !== record.pgid || before?.pgid !== record.pid) return { reason: "PID is not a live process group leader" };
    let parent: number;
    let cwd: string;
    let matches: boolean;
    let started: number;
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${record.pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      if (fields[0] === "Z") return { reason: "process is a zombie" };
      parent = Number(fields[1]);
      const argv = readFileSync(`/proc/${record.pid}/cmdline`, "utf8").split("\0");
      if (argv.at(-1) === "") argv.pop();
      matches = argv.length === 3 && ["/bin/sh", "/bin/bash", "/bin/zsh", "/usr/bin/bash", "/usr/bin/zsh"].includes(argv[0]!) && argv[1] === "-c" && argv[2] === record.cmd;
      cwd = readlinkSync(`/proc/${record.pid}/cwd`);
      const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"));
      const hz = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8", timeout: 2_000 }).trim());
      started = (Number(boot?.[1]) + Number(fields[19]) / hz) * 1_000;
      if (!boot || !Number.isFinite(hz) || hz <= 0) return { reason: "OS start time unavailable" };
    } else if (process.platform === "darwin") {
      const ps = (field: string): string => execFileSync("ps", ["-ww", "-o", `${field}=`, "-p", String(record.pid)], { encoding: "utf8", timeout: 2_000, env: { ...process.env, LC_ALL: "C" } }).trim();
      parent = Number(ps("ppid"));
      const args = ps("args");
      matches = ["/bin/sh", "/bin/bash", "/bin/zsh"].some(shell => args === `${shell} -c ${record.cmd}`);
      const listed = execFileSync("lsof", ["-a", "-p", String(record.pid), "-d", "cwd", "-Fn"], { encoding: "utf8", timeout: 2_000 });
      const names = listed.split("\n").filter(line => line.startsWith("n"));
      if (names.length !== 1) return { reason: "cwd unavailable" };
      cwd = names[0]!.slice(1);
      started = Date.parse(ps("lstart"));
    } else return { reason: "legacy verification unsupported on this OS" };
    if (!(daemonPid !== undefined && parent === daemonPid) && !matches) return { reason: "parent and serve argv do not match" };
    if (realpathSync(cwd) !== realpathSync(worktree)) return { reason: "cwd differs from work dir" };
    if (!Number.isFinite(earliest) || !Number.isFinite(started) || started <= earliest) return { reason: "OS start time is not later than record timestamp" };
    const after = readProcessIdentity(record.pid);
    if (after?.pgid !== before.pgid || after?.start_time !== before.start_time) return { reason: "process changed during verification" };
    return { start_time: before.start_time };
  } catch {
    return { reason: "process metadata unreadable" };
  }
}

export function ownershipRefusal(record: ProcessIdentity): string | undefined {
  if (!Number.isInteger(record.pid) || record.pid <= 1 || record.pid !== record.pgid) return "record has no dedicated process group; left alone";
  if (record.start_time === undefined) return "record has no process start time; left alone";
  const current = readProcessIdentity(record.pid);
  if (current === undefined) return "process identity unavailable; left alone";
  if (current.pgid !== record.pgid) return "process group differs from record; left alone";
  if (current.start_time !== record.start_time) return "process start time differs from record; left alone";
  return undefined;
}

export function processBelongsToEnv(record: ProcessIdentity): Promise<boolean> {
  return Promise.resolve(ownershipRefusal(record) === undefined);
}

export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function groupBelongsToEnv(record: ProcessIdentity): Promise<boolean> {
  return Promise.resolve(groupAlive(record.pgid) && ownershipRefusal(record) === undefined);
}

export async function stopEnvGroup(record: ProcessIdentity): Promise<boolean> {
  if (record.pid === 0 && record.pgid === 0) return false;
  if (!Number.isInteger(record.pgid) || record.pgid <= 1) throw new NectarError("E_BUSY", "Runtime ownership unknown: record has no dedicated process group; left alone", { ownership_refusal: true });
  if (!groupAlive(record.pgid)) return false;
  const refusal = ownershipRefusal(record);
  if (refusal !== undefined) throw new NectarError("E_BUSY", `Runtime ownership unknown: ${refusal}`, { ownership_refusal: true, hint: `Verify PID ${record.pid} and PGID ${record.pgid} with ps -o pid,pgid,lstart -p ${record.pid}; after confirming ownership, stop that group manually, then retry nectar stop or nectar rm --force` });
  await stopProcessGroup(record.pgid, 2_000, record);
  return true;
}

export async function stopProcessGroup(pgid: number, waitMs = 2_000, identity?: ProcessIdentity): Promise<void> {
  const groupAlive = (): boolean => {
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  if (!Number.isInteger(pgid) || pgid <= 1 || !groupAlive()) return;
  // EPERM means the pgid now belongs to another user's process (recycled after a
  // reboot or long-dead record) — never escalate against a group that isn't ours.
  try {
    process.kill(-pgid, "SIGTERM");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") return;
    if (code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + waitMs;
  while (groupAlive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (groupAlive()) {
    if (identity !== undefined) {
      const refusal = ownershipRefusal(identity);
      if (refusal !== undefined) throw new NectarError("E_BUSY", `Runtime ownership unknown: ${refusal}`, { ownership_refusal: true, hint: `Verify PID ${identity.pid} and PGID ${identity.pgid} with ps -o pid,pgid,lstart -p ${identity.pid}; after confirming ownership, stop that group manually, then retry nectar stop or nectar rm --force` });
    }
    try {
      process.kill(-pgid, "SIGKILL");
      const killedDeadline = Date.now() + waitMs;
      while (groupAlive() && Date.now() < killedDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
    }
  }
}

export function currentPublisher(): { hive_bee?: string; hive_session?: string; user: string } {
  const hiveBee = process.env.HIVE_BEE ?? process.env.HIVE_BEE_ID;
  const hiveSession = process.env.HIVE_SESSION ?? process.env.HIVE_SESSION_ID ?? (process.env.HIVE_BEE === undefined ? undefined : process.env.HIVE_BEE_ID);
  return {
    ...(hiveBee === undefined ? {} : { hive_bee: hiveBee }),
    ...(hiveSession === undefined ? {} : { hive_session: hiveSession }),
    user: os.userInfo().username,
  };
}
