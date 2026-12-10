import { describe, it, expect, vi } from 'vitest';

const df = vi.fn();
let runtime: () => Promise<unknown> = async () => ({
  client: { df },
  socketPath: '/s',
  kind: 'podman',
});
vi.mock('../src/podman/client.js', () => ({
  resolveRuntime: () => runtime(),
  safe: async (fn: () => Promise<unknown>) => {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      return { ok: false, error: { kind: 'unknown', userMessage: String(err), raw: '' } };
    }
  },
}));

const { readUnusedImages } = await import('../src/probes/disk.js');

describe('readUnusedImages', () => {
  it('asks the runtime with a signal that aborts a report that hangs', async () => {
    df.mockResolvedValueOnce({ Images: [] });
    await readUnusedImages();
    const [opts] = df.mock.calls[0] as [{ abortSignal?: unknown }];
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('settles with nothing when the report is aborted', async () => {
    df.mockRejectedValueOnce(new DOMException('aborted', 'TimeoutError'));
    expect(await readUnusedImages()).toBeNull();
  });

  it('settles with nothing in time when finding the runtime hangs', async () => {
    const saved = runtime;
    runtime = () => new Promise(() => undefined);
    try {
      const t0 = Date.now();
      expect(await readUnusedImages(50)).toBeNull();
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      runtime = saved;
    }
  });
});
