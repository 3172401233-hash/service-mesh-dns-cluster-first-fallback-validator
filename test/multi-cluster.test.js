import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_TYPES,
  EVENT_TYPES,
  LOCAL_ABSENT,
  LOCAL_ALL_UNHEALTHY,
  SOURCE_ERROR,
  SOURCE_REMOTE,
} from '../src/index.js';
import { createMachine, QUERY } from './helpers.js';

test('本地服务不存在时按 remoteClusters 顺序选择第一个健康远端', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', healthy: true },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-c', [
    { host: '10.2.0.1', healthy: true },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.source, SOURCE_REMOTE);
  assert.equal(result.cluster, 'cluster-b');
  assert.equal(result.reason, LOCAL_ABSENT);
});

test('首选远端全部不健康时故障切换到下一个健康集群', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-c', [
    { host: '10.2.0.1', healthy: true },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.cluster, 'cluster-c');
  assert.equal(result.source, SOURCE_REMOTE);
});

test('所有远端集群都不健康时返回错误并写负缓存', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-c', [
    { host: '10.2.0.1', healthy: false },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.source, SOURCE_ERROR);
  assert.equal(result.error.code, 'no_healthy_remote_cluster');
  assert.equal(result.reason, LOCAL_ALL_UNHEALTHY);
  assert.equal(machine.getErrorCache(QUERY).length, 1);
  assert.equal(machine.getFallbackIntervals(QUERY).length, 0);
});

test('同名服务在多个集群中各自独立，回退只在本地不可用时发生', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', healthy: true },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', healthy: true },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-c', [
    { host: '10.2.0.1', healthy: true },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.cluster, 'cluster-a');
  assert.equal(result.source, 'local');
  assert.equal(machine.getFallbackIntervals(QUERY).length, 0);
});

test('远端端点在缓存 TTL 内失联时，事件使回退缓存失效并重新故障切换', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 30 });
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-c', [
    { host: '10.2.0.1', port: 8080, healthy: true },
  ]);

  const first = await machine.resolve(QUERY);
  assert.equal(first.cluster, 'cluster-b');

  clock.advance(1000);
  const summary = await machine.handleEvent({
    type: EVENT_TYPES.ENDPOINT_UNHEALTHY,
    query: QUERY,
    cluster: 'cluster-b',
    endpoint: { host: '10.1.0.1', port: 8080 },
  });
  assert.deepEqual(summary.invalidated, [{ source: SOURCE_REMOTE, cluster: 'cluster-b' }]);
  assert.ok(
    machine.getActions(QUERY).some((a) => a.type === ACTION_TYPES.INVALIDATE_FALLBACK),
  );

  const failedOver = await machine.resolve(QUERY);
  assert.equal(failedOver.cluster, 'cluster-c');
  assert.equal(failedOver.cacheHit, false);
});

test('回退区间在同一轮本地故障中保持复用，不会重复打开', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 1 });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', healthy: true },
  ]);

  await machine.resolve(QUERY);
  clock.advance(1100);
  await machine.resolve(QUERY);
  clock.advance(1100);
  await machine.resolve(QUERY);

  const intervals = machine.getFallbackIntervals(QUERY);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].until, null);
});
