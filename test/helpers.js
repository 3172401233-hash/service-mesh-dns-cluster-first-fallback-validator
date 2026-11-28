import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DnsResolutionStateMachine } from '../src/index.js';

export const EPOCH = 1_000_000;

export function createClock(start = EPOCH) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
    set(value) {
      current = value;
    },
  };
}

export async function createMachine(overrides = {}) {
  const clock = overrides.clock ?? createClock();
  const machine = new DnsResolutionStateMachine({
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b', 'cluster-c'],
    ttlSeconds: 30,
    negativeTtlSeconds: 5,
    fallbackPolicy: 'automatic',
    now: clock.now,
    ...overrides,
  });
  await machine.store.load();
  return { machine, clock };
}

export async function tempCacheFile() {
  const dir = await mkdtemp(join(tmpdir(), 'dns-sm-'));
  return join(dir, 'cache.json');
}

export async function cleanupFile(filePath) {
  const dir = join(filePath, '..');
  await rm(dir, { recursive: true, force: true });
}

export const QUERY = 'orders.default.svc.cluster.local';
