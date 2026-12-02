import os from "node:os";
import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { appendFile, link, mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { groupAlive, ownershipRefusal, pidAlive, readProcessCommand, readProcessIdentity } from "./commands.js";
import { asNectarError, NectarError } from "./errors.js";
import { givenUp, hasProbeableServe, probeLiveness } from "./liveness.js";
import { portAvailable } from "./ports.js";
import { rotateLog } from "./logs.js";
import type { NectarPaths } from "./paths.js";
import { DEFAULT_TOUCH_EVERY_MS, EnvProxy, upstreamOf } from "./proxy.js";
import type { NectarService, ReviveResult } from "./service.js";
import type { EnvRecord, Liveness, ServeRecord } from "./types.js";

export interface SupervisorOptions {
  intervalMs?: number;
  gcIntervalMs?: number;
  unhealthyRestartAfter?: number;
  maxRevives?: number;
  reviveWindowMs?: number;
  backoffBaseMs?: number;
  bootTimeMs?: number;
  probe?: (serve: ServeRecord) => Promise<Liveness>;
  log?: (event: Record<string, unknown>) => void;
  front?: boolean;
  touchEveryMs?: number;
}

export const DEFAULT_INTERVAL_MS = 30_000;
export const DEFAULT_GC_INTERVAL_MS = 60 * 60_000;

interface Watch {
  revives: number[];
  unhealthyStreak: number;
  ownedPid?: number;
}

type SupervisedRecord = EnvRecord & { serve: ServeRecord };
type FrontedRecord = SupervisedRecord & { serve: { tailnet_port: number } };

export function fronted(record: EnvRecord): record is FrontedRecord {
  return (
    record.mode === "web" &&
    record.serve !== undefined &&
    (hasProbeableServe(record) || record.status === "warm" || (record.status === "publishing" && record.serve.proxy_port !== undefined)) &&
    !givenUp(record) &&
    record.serve.tailnet_port !== undefined
  );
}

type FrontingService = Pick<NectarService, "assignProxyPort" | "releaseProxyPort" | "unfront" | "touchView"> & Partial<Pick<NectarService, "wakeWeb" | "store">>;

export class ProxyHub {
  private readonly proxies = new Map<string, EnvProxy>();
  private readonly touchedAt = new Map<string, number>();
  private readonly viewedAt = new Map<string, number>();
  private syncing: Promise<string[]> = Promise.resolve([]);

  constructor(
    private readonly service: FrontingService,
    private readonly touchEveryMs: number,
    private readonly log: (event: Record<string, unknown>) => void,
  ) {}

  views(): ReadonlyMap<string, number> {
    return this.viewedAt;
  }

  activity(name: string): { active: boolean; viewedAt?: number; known: boolean } {
    return { known: this.proxies.has(name), active: this.proxies.get(name)?.busy ?? true, ...(this.viewedAt.has(name) ? { viewedAt: this.viewedAt.get(name)! } : {}) };
  }

  ports(): Map<string, number> {
    return new Map([...this.proxies].map(([name, proxy]) => [name, proxy.port]));
  }

  sync(records: EnvRecord[]): Promise<string[]> {
    this.syncing = this.syncing.catch(() => []).then(async () => this.reconcile(await this.service.store?.listEnvs() ?? records));
    return this.syncing;
  }

  private async reconcile(records: EnvRecord[]): Promise<string[]> {
    const wanted = new Map(records.filter(fronted).map((record) => [record.name, record]));
    for (const [name, proxy] of this.proxies) {
      if (wanted.has(name)) continue;
      this.proxies.delete(name);
      this.touchedAt.delete(name);
      this.viewedAt.delete(name);
      await proxy.close();
      this.log({ event: "proxy_closed", env: name, port: proxy.port });
    }
    const opened: string[] = [];
    await Promise.all(
      [...wanted.values()].map(async (record) => {
        try {
          if (await this.ensure(record)) opened.push(record.name);
        } catch (error) {
          this.log({ event: "error", phase: "proxy", env: record.name, message: asNectarError(error).message });
        }
      }),
    );
    return opened;
  }

  private async ensure(record: FrontedRecord): Promise<boolean> {
    const upstream = record.serve.upstream_host === undefined ? upstreamOf(record.urls.local === `http://127.0.0.1:${record.serve.proxy_port}` ? null : record.urls.local, record.serve.upstream_port ?? 0) : { host: record.serve.upstream_host, port: record.serve.upstream_port ?? 0 };
    const existing = this.proxies.get(record.name);
    if (existing !== undefined && (record.serve.proxy_port === undefined || existing.port === record.serve.proxy_port)) {
      const moved = existing.upstream.port !== upstream.port || existing.upstream.host !== upstream.host;
      existing.upstream = upstream;
      return moved;
    }
    const port = record.serve.proxy_port ?? (await this.service.assignProxyPort(record.name));
    if (port === undefined) return false;
    if (existing !== undefined) {
      this.proxies.delete(record.name);
      await existing.close();
    }
    const proxy = new EnvProxy(record.name, port, upstream, () => this.viewed(record.name), this.service.wakeWeb === undefined ? undefined : () => this.service.wakeWeb!(record.name));
    try {
      await proxy.listen();
    } catch (error) {
      this.log({ event: "proxy_port_taken", env: record.name, port, message: asNectarError(error).message });
      await this.service.releaseProxyPort(record.name, port);
      return false;
    }
    this.proxies.set(record.name, proxy);
    this.log({ event: "proxy", env: record.name, port, upstream: upstream.port });
    return true;
  }

  private viewed(name: string): void {
    const nowMs = Date.now();
    this.viewedAt.set(name, nowMs);
    const last = this.touchedAt.get(name);
    if (last !== undefined && nowMs - last < this.touchEveryMs) return;
    this.touchedAt.set(name, nowMs);
    this.service
      .touchView(name)
      .then((expiresAt) => {
        if (expiresAt !== undefined) this.log({ event: "touch", env: name, expires_at: expiresAt });
        else if (this.touchedAt.get(name) === nowMs) this.touchedAt.delete(name);
      })
      .catch(() => { if (this.touchedAt.get(name) === nowMs) this.touchedAt.delete(name); });
  }

  async close(): Promise<void> {
    for (const proxy of this.proxies.values()) {
      const restored = await this.service.unfront(proxy.env).catch(() => false);
      await proxy.close();
      this.log({ event: "proxy_closed", env: proxy.env, port: proxy.port, direct: restored });
    }
    this.proxies.clear();
  }
}

export function supervised(record: EnvRecord, nowMs: number): record is SupervisedRecord {
  return (
    record.mode === "web" &&
    hasProbeableServe(record) &&
    !givenUp(record) &&
    Date.parse(record.expires_at) > nowMs
  );
}

export class Supervisor {
  readonly intervalMs: number;
  readonly gcIntervalMs: number;
  private readonly unhealthyRestartAfter: number;
  private readonly maxRevives: number;
  private readonly reviveWindowMs: number;
  private readonly backoffBaseMs: number;
  private readonly bootTimeMs: number;
  private readonly probe: (serve: ServeRecord) => Promise<Liveness>;
  private readonly log: (event: Record<string, unknown>) => void;
  private readonly watches = new Map<string, Watch>();
  private readonly pendingMesh = new Set<string>();
  readonly hub: ProxyHub | undefined;
  private timer: NodeJS.Timeout | undefined;
  private cycling: Promise<void> | undefined;
  private lastGcAt = 0;
  private stopped = false;
  private watcher: FSWatcher | undefined;
  private frontSync: Promise<void> | undefined;
  private frontDirty = false;

  constructor(
    readonly service: NectarService,
    options: SupervisorOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.gcIntervalMs = options.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS;
    this.unhealthyRestartAfter = options.unhealthyRestartAfter ?? 3;
    this.maxRevives = options.maxRevives ?? 3;
    this.reviveWindowMs = options.reviveWindowMs ?? 10 * 60_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 10_000;
    this.bootTimeMs = options.bootTimeMs ?? Date.now() - os.uptime() * 1_000;
    this.probe = options.probe ?? (async (serve) => probeLiveness(serve));
    this.log = options.log ?? (() => undefined);
    this.hub = options.front === true ? new ProxyHub(service, options.touchEveryMs ?? DEFAULT_TOUCH_EVERY_MS, this.log) : undefined;
    if (this.hub !== undefined) service.setCapacityActivity?.((name) => this.hub!.activity(name));
  }

  async start(onRestored?: () => Promise<void>): Promise<void> {
    this.log({ event: "start", interval_ms: this.intervalMs, gc_interval_ms: this.gcIntervalMs, boot_at: new Date(this.bootTimeMs).toISOString() });
    if (this.hub !== undefined) {
      this.watcher = watch(this.service.paths.envs, () => this.syncFront());
      this.watcher.on("error", (error) => this.log({ event: "error", phase: "front_watch", message: error.message }));
    }
    if (this.hub === undefined) await this.sweep(true);
    else {
      const records = await this.service.store.listEnvs();
      for (const name of await this.hub.sync(records)) this.pendingMesh.add(name);
      await Promise.all(records.filter(fronted).map(async (record) => this.reassertMesh(record)));
    }
    if (this.stopped) return;
    await onRestored?.();
    if (this.hub !== undefined) await this.sweep(false);
    await this.gc();
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.watcher?.close();
    await this.frontSync;
    if (this.timer !== undefined) clearTimeout(this.timer);
    await this.cycling;
    await this.hub?.close();
    this.log({ event: "stop" });
  }

  private syncFront(): void {
    this.frontDirty = true;
    if (this.frontSync !== undefined || this.stopped) return;
    this.frontSync = (async () => {
      while (this.frontDirty && !this.stopped) {
        this.frontDirty = false;
        const records = await this.service.store.listEnvs();
        for (const name of await this.hub?.sync(records) ?? []) this.pendingMesh.add(name);
      }
    })().catch((error: unknown) => this.log({ event: "error", phase: "front_sync", message: asNectarError(error).message }))
      .finally(() => { this.frontSync = undefined; });
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.cycling = this.cycle().finally(() => {
        this.cycling = undefined;
        this.schedule();
      });
    }, this.intervalMs);
  }

  private async cycle(): Promise<void> {
    await this.sweep(false);
    if (Date.now() - this.lastGcAt >= this.gcIntervalMs) await this.gc();
    else for (const name of await this.service.idleStop(this.hub?.views())) this.log({ event: "idle_stop", env: name });
  }

  async sweep(restore: boolean): Promise<void> {
    let records: EnvRecord[];
    try {
      await this.service.clearDeadPublishing();
      records = await this.service.store.listEnvs();
    } catch (error) {
      this.log({ event: "error", phase: "sweep", message: asNectarError(error).message });
      return;
    }
    if (records.some((record) => record.static_route !== undefined)) await this.service.restoreSharedStatic().catch((error: unknown) => this.log({ event: "error", phase: "shared_static", message: asNectarError(error).message }));
    const nowMs = Date.now();
    const names = new Set(records.map((record) => record.name));
    for (const name of this.watches.keys()) if (!names.has(name)) this.watches.delete(name);
    if (this.hub !== undefined) for (const name of await this.hub.sync(records)) this.pendingMesh.add(name);
    await Promise.all(
      records.map(async (record) => {
        try {
          await this.inspect(record, restore, nowMs);
        } catch (error) {
          this.log({ event: "error", env: record.name, message: asNectarError(error).message });
        }
      }),
    );
  }

  private watchFor(name: string): Watch {
    let watch = this.watches.get(name);
    if (watch === undefined) {
      watch = { revives: [], unhealthyStreak: 0 };
      this.watches.set(name, watch);
    }
    return watch;
  }

  private async inspect(record: EnvRecord, restore: boolean, nowMs: number): Promise<void> {
    if (record.status === "warm" && record.mode === "web" && record.serve !== undefined && (restore || this.pendingMesh.has(record.name))) await this.reassertMesh(record as SupervisedRecord);
    if (await this.portFreedSinceBoot(record, nowMs)) {
      await this.revive(record as SupervisedRecord, false, "port_freed_after_boot");
      return;
    }
    if (!supervised(record, nowMs)) {
      this.watches.delete(record.name);
      if (record.status !== "warm") this.pendingMesh.delete(record.name);
      return;
    }
    const watch = this.watchFor(record.name);
    if (Date.parse(record.serve.started_at ?? record.published_at) < this.bootTimeMs && !this.ownsLiveServe(record.serve, watch)) {
      await this.revive(record, false, "restore_after_boot");
      return;
    }
    const liveness = await this.probe(record.serve);
    if (liveness.state === "serving" && !liveness.pid_alive) {
      const message = `Upstream port ${record.serve.upstream_port} answers but the process Nectar started is gone; another process holds it`;
      if (await this.service.giveUp(record.name, record.serve.pid, "E_PORTS", message)) {
        this.log({ event: "port_taken", env: record.name, port: record.serve.upstream_port ?? null });
      }
      this.forget(record.name);
      return;
    }
    if (liveness.state === "serving") {
      watch.unhealthyStreak = 0;
      if (restore || this.pendingMesh.has(record.name)) await this.reassertMesh(record);
      return;
    }
    if (liveness.state === "unhealthy") {
      watch.unhealthyStreak += 1;
      if (watch.unhealthyStreak >= this.unhealthyRestartAfter) await this.revive(record, true, "unhealthy");
      return;
    }
    await this.revive(record, false, liveness.reason);
  }

  private ownsLiveServe(serve: ServeRecord, watch: Watch): boolean {
    if (watch.ownedPid === serve.pid) return true;
    if (!groupAlive(serve.pgid) || ownershipRefusal(serve) !== undefined) return false;
    watch.ownedPid = serve.pid;
    return true;
  }

  private async portFreedSinceBoot(record: EnvRecord, nowMs: number): Promise<boolean> {
    return (
      record.mode === "web" &&
      record.status === "crashed" &&
      record.failure?.code === "E_PORTS" &&
      Date.parse(record.failure.failed_at) < this.bootTimeMs &&
      record.serve?.upstream_port !== undefined &&
      Date.parse(record.expires_at) > nowMs &&
      (await portAvailable(record.serve.upstream_port))
    );
  }

  private forget(name: string): void {
    this.watches.delete(name);
    this.pendingMesh.delete(name);
  }

  private async reassertMesh(record: SupervisedRecord): Promise<void> {
    if (record.urls.mesh === null || record.serve.tailnet_port === undefined) return;
    if (await this.service.reassertMesh(record.name)) {
      this.pendingMesh.delete(record.name);
      this.log({ event: "mesh", env: record.name, tailnet_port: record.serve.tailnet_port });
    } else {
      this.pendingMesh.add(record.name);
    }
  }

  private async revive(record: SupervisedRecord, kill: boolean, cause: string): Promise<void> {
    const watch = this.watchFor(record.name);
    const nowMs = Date.now();
    watch.revives = watch.revives.filter((at) => nowMs - at < this.reviveWindowMs);
    if (watch.revives.length >= this.maxRevives) {
      const message = `Revived ${watch.revives.length} times within ${Math.round(this.reviveWindowMs / 1_000)}s and it still dies; republish to retry`;
      const marked = await this.service.giveUp(record.name, record.serve.pid, "E_CRASH_LOOP", message);
      this.forget(record.name);
      if (marked) this.log({ event: "crash_loop", env: record.name, revives: watch.revives.length, cause });
      return;
    }
    const last = watch.revives.at(-1);
    if (last !== undefined && nowMs - last < this.backoffBaseMs * 2 ** (watch.revives.length - 1)) return;
    watch.revives.push(nowMs);
    watch.unhealthyStreak = 0;
    const result: ReviveResult = await this.service
      .revive(record.name, { expectPid: record.serve.pid, kill })
      .catch((error: unknown) => ({ revived: false, reason: asNectarError(error).code }));
    if (result.reason === "record_changed" || result.reason === "E_BUSY") {
      watch.revives.pop();
      return;
    }
    if (result.reason === "E_PORTS") {
      this.forget(record.name);
      this.log({ event: "port_taken", env: record.name, cause, port: record.serve.upstream_port ?? null });
      return;
    }
    if (result.revived && result.mesh !== true && record.urls.mesh !== null && record.serve.tailnet_port !== undefined) {
      this.pendingMesh.add(record.name);
    }
    if (result.mesh === true) this.pendingMesh.delete(record.name);
    this.log({
      event: result.revived ? "revived" : "revive_failed",
      env: record.name,
      cause,
      reason: result.reason,
      attempt: watch.revives.length,
      port: record.serve.upstream_port ?? null,
      ...(result.pid === undefined ? {} : { pid: result.pid }),
      ...(result.mesh === undefined ? {} : { mesh: result.mesh }),
    });
  }

  async gc(): Promise<void> {
    this.lastGcAt = Date.now();
    try {
      const views = this.hub?.views();
      const report = await this.service.gc(views === undefined ? {} : { viewedAt: views });
      this.log({ event: "gc", transitions: report.transitions, serve_orphans: report.serve_orphans, skipped: report.skipped, exposures: report.exposures });
    } catch (error) {
      this.log({ event: "error", phase: "gc", message: asNectarError(error).message });
    }
  }
}

export function daemonLogFile(paths: NectarPaths): string {
  return path.join(paths.logs, "nectard.log");
}

export function pidFile(paths: NectarPaths): string {
  return path.join(paths.root, "nectard.pid");
}

export async function runningDaemonPid(paths: NectarPaths): Promise<number | undefined> {
  const pid = Number((await readFile(pidFile(paths), "utf8").catch(() => "")).trim());
  return Number.isInteger(pid) && pid > 1 && pidAlive(pid) ? pid : undefined;
}

interface DaemonClaim {
  pid: number;
  start_time?: string;
}

function claimDir(paths: NectarPaths): string {
  return path.join(paths.root, "nectard.lock");
}

function looksLikeNectard(pid: number): boolean {
  const command = readProcessCommand(pid);
  return command !== undefined && /nectar/i.test(command) && /\bdaemon run\b/.test(command);
}

function claimHeld(claim: DaemonClaim): boolean {
  if (!pidAlive(claim.pid)) return false;
  const identity = claim.start_time === undefined ? undefined : readProcessIdentity(claim.pid);
  return identity === undefined ? looksLikeNectard(claim.pid) : identity.start_time === claim.start_time;
}

function parseClaim(content: string): DaemonClaim | undefined {
  try {
    const parsed = JSON.parse(content) as Partial<DaemonClaim>;
    if (!Number.isInteger(parsed.pid) || (parsed.pid ?? 0) <= 1) return undefined;
    return { pid: parsed.pid!, ...(typeof parsed.start_time === "string" ? { start_time: parsed.start_time } : {}) };
  } catch {
    return undefined;
  }
}

async function exclusiveWrite(file: string, content: string): Promise<boolean> {
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await writeTemporary(temporary, content);
  try {
    await link(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function writeTemporary(file: string, content: string): Promise<void> {
  const handle = await open(file, "wx", 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function claimPidFile(paths: NectarPaths, log: (event: Record<string, unknown>) => void = () => undefined): Promise<() => Promise<void>> {
  const file = pidFile(paths);
  const dir = claimDir(paths);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const startTime = readProcessIdentity(process.pid)?.start_time;
  const self: DaemonClaim = { pid: process.pid, ...(startTime === undefined ? {} : { start_time: startTime }) };
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const generations = (await readdir(dir)).filter((name) => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a);
    const top = generations[0];
    if (top === undefined) {
      const legacy = Number((await readFile(file, "utf8").catch(() => "")).trim());
      if (Number.isInteger(legacy) && legacy > 1 && legacy !== process.pid && pidAlive(legacy) && looksLikeNectard(legacy)) {
        throw new NectarError("E_BUSY", `nectard is already running for ${paths.root} (pid ${legacy})`);
      }
    } else {
      const content = await readFile(path.join(dir, String(top)), "utf8").catch((error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? undefined : ""));
      if (content === undefined) continue;
      const claim = parseClaim(content);
      if (claim !== undefined && claim.pid !== process.pid && claimHeld(claim)) {
        throw new NectarError("E_BUSY", `nectard is already running for ${paths.root} (pid ${claim.pid})`);
      }
    }
    const generation = (top ?? 0) + 1;
    const mine = path.join(dir, String(generation));
    if (!(await exclusiveWrite(mine, `${JSON.stringify(self)}\n`))) continue;
    await Promise.all(generations.map((name) => unlink(path.join(dir, String(name))).catch(() => undefined)));
    const previous = (await readFile(file, "utf8").catch(() => undefined))?.trim();
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await writeTemporary(temporary, `${process.pid}\n`);
    await rename(temporary, file);
    if (previous !== undefined && previous !== String(process.pid)) {
      log({ event: "stale_pidfile", previous: previous.slice(0, 64), replaced_with: process.pid });
    }
    return async () => {
      await unlink(mine).catch(() => undefined);
      if ((await runningDaemonPid(paths)) === process.pid) await unlink(file).catch(() => undefined);
    };
  }
  throw new NectarError("E_BUSY", `Another nectard is starting for ${paths.root}; retry shortly`);
}

export function daemonLogger(paths: NectarPaths, maxBytes: number, echo: (line: string) => void): (event: Record<string, unknown>) => void {
  const file = daemonLogFile(paths);
  let chain: Promise<void> = Promise.resolve();
  return (event) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
    echo(line);
    chain = chain
      .then(async () => {
        if (event.event === "start" || event.event === "gc") await rotateLog(file, maxBytes, paths.root);
        await appendFile(file, line, { mode: 0o600 });
      })
      .catch(() => undefined);
  };
}
