import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  CacheStore,
  DnsResolutionStateMachine,
  EVENT_TYPES,
  SOURCE_LOCAL,
  SOURCE_REMOTE,
} from '../src/index.js';
import { createClock, createMachine, QUERY, tempCacheFile, cleanupFile } from './helpers.js';

test('解析结果写入 JSON 缓存文件，新实例可恢复缓存命中', async (t) => {
  const cacheFile = await tempCacheFile();
  t.after(() => cleanupFile(cacheFile));
  const clock = createClock();

  const first = await DnsResolutionStateMachine.create({
    cacheFile,
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b'],
    now: clock.now,
  });
  first.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: true },
  ]);
  const result = await first.resolve(QUERY);
  assert.equal(result.source, SOURCE_LOCAL);
  await first.persist();

  const onDisk = JSON.parse(await readFile(cacheFile, 'utf8'));
  assert.equal(onDisk.entries[QUERY].source, SOURCE_LOCAL);

  const restored = await DnsResolutionStateMachine.create({
    cacheFile,
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b'],
    now: clock.now,
  });
  const cached = await restored.resolve(QUERY);
  assert.equal(cached.cacheHit, true);
  assert.equal(cached.cluster, 'cluster-a');
  assert.equal(cached.endpoints[0].host, '10.0.0.1');
});

test('进行中的回退区间随缓存持久化，恢复后本地恢复可关闭同一区间', async (t) => {
  const cacheFile = await tempCacheFile();
  t.after(() => cleanupFile(cacheFile));
  const clock = createClock();

  const first = await DnsResolutionStateMachine.create({
    cacheFile,
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b'],
    ttlSeconds: 30,
    now: clock.now,
  });
  first.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  first.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);
  const fallback = await first.resolve(QUERY);
  assert.equal(fallback.source, SOURCE_REMOTE);

  clock.advance(5_000);
  const second = await DnsResolutionStateMachine.create({
    cacheFile,
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b'],
    ttlSeconds: 30,
    now: clock.now,
  });
  second.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  second.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const intervalsBefore = second.getFallbackIntervals(QUERY);
  assert.equal(intervalsBefore.length, 1);
  assert.equal(intervalsBefore[0].until, null);

  const summary = await second.handleEvent({
    type: EVENT_TYPES.ENDPOINT_HEALTHY,
    query: QUERY,
    cluster: 'cluster-a',
    endpoint: { host: '10.0.0.1', port: 8080 },
  });
  assert.equal(summary.localRecovered, true);
  assert.equal(second.getFallbackIntervals(QUERY)[0].id, intervalsBefore[0].id);
  assert.notEqual(second.getFallbackIntervals(QUERY)[0].until, null);

  const restored = await second.resolve(QUERY);
  assert.equal(restored.source, SOURCE_LOCAL);
});

test('注入共享 CacheStore 时两个状态机实例看到同一份缓存', async () => {
  const clock = createClock();
  const store = new CacheStore(':memory:');
  const { machine } = await createMachine({ store, now: clock.now });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', healthy: true },
  ]);
  await machine.resolve(QUERY);

  const peer = new DnsResolutionStateMachine({
    localCluster: 'cluster-a',
    remoteClusters: ['cluster-b'],
    store,
    now: clock.now,
  });
  const result = await peer.resolve(QUERY);
  assert.equal(result.cacheHit, true);
  assert.equal(result.source, SOURCE_LOCAL);
});
