import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  probeDisk,
  singleFlight,
  unusedImages,
  warnBelowBytes,
  type DiskProbeDeps,
} from '../src/probes/disk.js';

const GIB = 1024 * 1024 * 1024;

/** A disk of 32 GiB with `freeGib` free, in 1 MiB blocks. */
function disk(freeGib: number): DiskProbeDeps['statfs'] {
  const block = 1024 * 1024;
  return async () => ({ bsize: block, blocks: 32 * 1024, bavail: Math.round(freeGib * 1024) });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('warnBelowBytes', () => {
  it('warns at a tenth of a mid-sized disk', () => {
    expect(warnBelowBytes(32 * GIB)).toBeCloseTo(3.2 * GIB);
  });

  it('never warns later than at 1 GiB free on a small disk', () => {
    expect(warnBelowBytes(8 * GIB)).toBe(GIB);
  });

  it('caps the warning at 4 GiB free on a large disk', () => {
    expect(warnBelowBytes(500 * GIB)).toBe(4 * GIB);
  });
});

describe('unusedImages', () => {
  it('sums what each unused image holds that no other image shares', () => {
    const r = unusedImages({
      LayersSize: 10 * GIB,
      Images: [
        { Id: 'run', Size: 3 * GIB, SharedSize: GIB, Containers: 1 },
        { Id: 'old-a', Size: 3 * GIB, SharedSize: GIB, Containers: 0 },
        { Id: 'old-b', Size: GIB, SharedSize: 0, Containers: 0 },
      ],
    });
    expect(r).toEqual({ count: 2, bytes: 3 * GIB });
  });

  it('counts an image listed once per tag only once, and not at all when one row is in use', () => {
    const r = unusedImages({
      Images: [
        { Id: 'old', Size: GIB, SharedSize: 0, Containers: 0 },
        { Id: 'old', Size: GIB, SharedSize: 0, Containers: 0 },
        { Id: 'run', Size: 2 * GIB, SharedSize: 0, Containers: 0 },
        { Id: 'run', Size: 2 * GIB, SharedSize: 0, Containers: 1 },
      ],
    });
    expect(r).toEqual({ count: 1, bytes: GIB });
  });

  it('gives up on counts the runtime did not compute, or on an unexpected shape', () => {
    expect(
      unusedImages({ Images: [{ Id: 'a', Size: GIB, SharedSize: -1, Containers: 0 }] }),
    ).toBeNull();
    expect(
      unusedImages({ Images: [{ Id: 'a', Size: GIB, SharedSize: 0, Containers: -1 }] }),
    ).toBeNull();
    expect(unusedImages({ Images: [null] })).toBeNull();
    expect(unusedImages(null)).toBeNull();
    expect(unusedImages({ Images: null })).toBeNull();
  });
});

describe('probeDisk', () => {
  it('does not look at images while there is enough space', async () => {
    const readUnusedImages = vi.fn();
    const r = await probeDisk({ statfs: disk(20), readUnusedImages });
    expect(r.status).toBe('ok');
    expect(readUnusedImages).not.toHaveBeenCalled();
    expect(r.message).toBe('20.00 GiB free of 32.00 GiB');
  });

  it('warns below a tenth of the disk and says what unused images hold', async () => {
    const r = await probeDisk({
      statfs: disk(2),
      readUnusedImages: async () => ({ count: 3, bytes: 1.5 * GIB }),
    });
    expect(r.status).toBe('warn');
    expect(r.message).toBe(
      '2.00 GiB free of 32.00 GiB; images no container uses hold about 1.50 GiB (3 images)',
    );
    expect(r.details).toMatchObject({ unusedImageCount: 3, unusedImageBytes: 1.5 * GIB });
  });

  it('keeps its verdict when the image report fails', async () => {
    const r = await probeDisk({
      statfs: disk(0.1),
      readUnusedImages: () => Promise.reject(new Error('socket hung up')),
    });
    expect(r.status).toBe('fail');
    expect(r.message).toBe('0.10 GiB free of 32.00 GiB');
  });

  it('keeps its verdict within the budget when the image report hangs', async () => {
    vi.stubEnv('PROBE_TIMEOUT_MS', '1500');
    const t0 = Date.now();
    const r = await probeDisk({
      statfs: disk(2),
      readUnusedImages: () => new Promise(() => undefined),
    });
    expect(r.status).toBe('warn');
    expect(r.message).toBe('2.00 GiB free of 32.00 GiB');
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('reports unknown when free space cannot be read', async () => {
    const r = await probeDisk({
      statfs: () => Promise.reject(new Error('ENOENT')),
      readUnusedImages: async () => null,
    });
    expect(r.status).toBe('unknown');
  });
});

describe('singleFlight', () => {
  it('shares one running call, and starts a new one after it settles', async () => {
    let finish: (v: number) => void = () => undefined;
    const fn = vi.fn(
      () =>
        new Promise<number>((resolve) => {
          finish = resolve;
        }),
    );
    const once = singleFlight(fn);
    const a = once();
    const b = once();
    expect(fn).toHaveBeenCalledTimes(1);
    finish(7);
    expect(await a).toBe(7);
    expect(await b).toBe(7);
    void once();
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
