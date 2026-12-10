import { statfs } from 'node:fs/promises';
import type { ProbeResult } from './types.js';
import { resolveRuntime, safe } from '../podman/client.js';
import { MIN_HOP_MS, startProbeDeadline } from './budget.js';

const DATA_DIR = process.env.DATA_DIR ?? '/data';
const GIB = 1024 * 1024 * 1024;
// The warning starts at a tenth of the disk: on a 32 GB card a fixed 1 GiB
// warned only once a single image update no longer fit. The floor keeps small
// disks from warning too late, and the cap keeps large ones from warning
// while plenty is left.
const WARN_FRACTION = 0.1;
const WARN_FLOOR_BYTES = GIB;
const WARN_CAP_BYTES = 4 * GIB;
const FAIL_BYTES = 256 * 1024 * 1024; // 256 MiB
// The runtime's disk usage report walks the whole image store; it must not
// hold up the free-space verdict it only adds a hint to.
const DF_TIMEOUT_MS = 3000;

/** Free space below which the probe warns, for a disk of `totalBytes`. */
export function warnBelowBytes(totalBytes: number): number {
  return Math.min(WARN_CAP_BYTES, Math.max(WARN_FLOOR_BYTES, totalBytes * WARN_FRACTION));
}

export interface UnusedImages {
  count: number;
  /** About the space removing them would free. */
  bytes: number;
}

/**
 * The images no container uses, and about the space removing them would
 * free: the sum of what each holds that no other image shares. An estimate
 * both ways: layers they share only among themselves would go too, while
 * podman finds shared layers through image links, so a base two of them
 * share without an image of its own counts twice. Null when the report is
 * not in the expected shape, or the runtime did not compute the counts
 * (Docker reports -1 then).
 */
export function unusedImages(df: unknown): UnusedImages | null {
  const images = (df as { Images?: unknown } | null)?.Images;
  if (!Array.isArray(images)) return null;
  const inUse = new Set<string>();
  const unused = new Map<string, number>();
  for (const img of images as Array<Record<string, unknown> | null>) {
    const id = img?.Id;
    const size = img?.Size;
    const shared = img?.SharedSize;
    const containers = img?.Containers;
    if (
      typeof id !== 'string' ||
      typeof size !== 'number' ||
      typeof shared !== 'number' ||
      typeof containers !== 'number' ||
      shared < 0 ||
      containers < 0
    ) {
      return null;
    }
    if (containers > 0) inUse.add(id);
    else unused.set(id, Math.max(0, size - shared));
  }
  // An image is listed once per tag; one row in use means it is in use.
  for (const id of inUse) unused.delete(id);
  let bytes = 0;
  for (const own of unused.values()) bytes += own;
  return { count: unused.size, bytes };
}

/** dockerode's `df()` passes an `abortSignal` on to the request; its type
 *  declarations leave the options out. */
type DfWithOptions = (opts: { abortSignal: AbortSignal }) => Promise<unknown>;

/** `promise`, or null once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const onAbort = (): void => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * The unused images, or null. One deadline covers finding the runtime and
 * the report, so this settles in time even when either hangs, and frees
 * whatever waits on it. The report request is aborted at the deadline.
 */
export async function readUnusedImages(
  timeoutMs: number = DF_TIMEOUT_MS,
): Promise<UnusedImages | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  const rt = await untilAborted(resolveRuntime(), signal);
  if (!rt) return null;
  const df = (rt.client.df as unknown as DfWithOptions).bind(rt.client);
  const report = await safe(() => df({ abortSignal: signal }));
  return report.ok ? unusedImages(report.value) : null;
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export interface DiskProbeDeps {
  statfs: (
    path: string,
  ) => Promise<{ bavail: number | bigint; bsize: number | bigint; blocks: number | bigint }>;
  readUnusedImages: () => Promise<UnusedImages | null>;
}

/**
 * `fn`, sharing one call among callers while it runs, so probes that come
 * while a slow report is still running join it rather than adding requests
 * of their own.
 */
export function singleFlight<T>(fn: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | undefined;
  return () => {
    running ??= fn().finally(() => {
      running = undefined;
    });
    return running;
  };
}

const defaultDeps: DiskProbeDeps = {
  statfs,
  readUnusedImages: singleFlight(() => readUnusedImages()),
};

export async function probeDisk(deps: DiskProbeDeps = defaultDeps): Promise<ProbeResult> {
  const t0 = Date.now();
  const deadline = startProbeDeadline();
  try {
    const s = await deps.statfs(DATA_DIR);
    const free = Number(s.bavail) * Number(s.bsize);
    const total = Number(s.blocks) * Number(s.bsize);
    const warnBelow = warnBelowBytes(total);
    const status = free < FAIL_BYTES ? 'fail' : free < warnBelow ? 'warn' : 'ok';
    const fmt = (n: number): string => `${(n / GIB).toFixed(2)} GiB`;
    // When space runs short, images left behind by updates and removed
    // plugins are the usual place to find it, so say how much they hold.
    // Some of them may be kept on purpose, as the rollback for an update.
    const unused =
      status !== 'ok' && deadline.allows(MIN_HOP_MS)
        ? await within(
            deps.readUnusedImages().catch(() => null),
            deadline.hop(DF_TIMEOUT_MS),
          )
        : null;
    const unusedNote =
      unused && unused.count > 0
        ? `; images no container uses hold about ${fmt(unused.bytes)} (${unused.count} image${unused.count === 1 ? '' : 's'})`
        : '';
    return {
      id: 'disk',
      label: 'Disk free on /data',
      status,
      message: `${fmt(free)} free of ${fmt(total)}${unusedNote}`,
      details: {
        freeBytes: free,
        totalBytes: total,
        warnBelowBytes: warnBelow,
        mount: DATA_DIR,
        ...(unused ? { unusedImageCount: unused.count, unusedImageBytes: unused.bytes } : {}),
      },
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    return {
      id: 'disk',
      label: 'Disk free on /data',
      status: 'unknown',
      message: err instanceof Error ? err.message : 'unknown error',
      durationMs: Date.now() - t0,
    };
  }
}
