import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_TYPES,
  EVENT_TYPES,
  LOCAL_ALL_UNHEALTHY,
  SOURCE_LOCAL,
  SOURCE_REMOTE,
} from '../src/index.js';
import { createMachine, QUERY } from './helpers.js';

test('本地全部不健康时回退远端，并记录回退区间', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.source, SOURCE_REMOTE);
  assert.equal(result.cluster, 'cluster-b');
  assert.equal(result.reason, LOCAL_ALL_UNHEALTHY);
  assert.equal(result.cacheHit, false);

  const intervals = machine.getFallbackIntervals(QUERY);
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].until, null);
  assert.equal(intervals[0].reason, LOCAL_ALL_UNHEALTHY);
});

test('本地端点恢复后立即切回本地，回退缓存失效并关闭回退区间', async () => {
  const { machine, clock } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const fallback = await machine.resolve(QUERY);
  assert.equal(fallback.source, SOURCE_REMOTE);
  const intervalId = fallback.intervalId;

  clock.advance(2000);
  const summary = await machine.handleEvent({
    type: EVENT_TYPES.ENDPOINT_HEALTHY,
    query: QUERY,
    cluster: 'cluster-a',
    endpoint: { host: '10.0.0.1', port: 8080 },
  });

  assert.equal(summary.localRecovered, true);
  assert.deepEqual(summary.invalidated, [{ source: SOURCE_REMOTE, cluster: 'cluster-b' }]);

  const interval = machine.getFallbackIntervals(QUERY)[0];
  assert.notEqual(interval.until, null);
  assert.equal(interval.id, intervalId);

  const restored = await machine.resolve(QUERY);
  assert.equal(restored.source, SOURCE_LOCAL);
  assert.equal(restored.cluster, 'cluster-a');
  assert.equal(restored.cacheHit, false);
  assert.equal(restored.endpoints[0].host, '10.0.0.1');

  const actions = machine.getActions(QUERY).map((action) => action.type);
  assert.ok(actions.includes(ACTION_TYPES.INVALIDATE_FALLBACK));
  assert.ok(actions.includes(ACTION_TYPES.SWITCH_BACK_LOCAL));
});

test('回归：回退答案不会被永久当成主答案，TTL 到期后重新评估本地', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 30 });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const first = await machine.resolve(QUERY);
  assert.equal(first.source, SOURCE_REMOTE);

  clock.advance(10_000);
  const stillCached = await machine.resolve(QUERY);
  assert.equal(stillCached.source, SOURCE_REMOTE);
  assert.equal(stillCached.cacheHit, true);

  clock.advance(20_001);
  machine.catalog.setHealth(QUERY, 'cluster-a', { host: '10.0.0.1', port: 8080 }, true);
  const afterTtl = await machine.resolve(QUERY);
  assert.equal(afterTtl.source, SOURCE_LOCAL);
  assert.equal(afterTtl.cacheHit, false);
});

test('本地服务从不存在变为存在时，错误缓存失效并恢复本地解析', async () => {
  const { machine } = await createMachine({ remoteClusters: [] });

  const errorResult = await machine.resolve(QUERY);
  assert.equal(errorResult.source, 'error');
  assert.equal(machine.getErrorCache(QUERY).length, 1);

  const summary = await machine.handleEvent({
    type: EVENT_TYPES.SERVICE_ADDED,
    query: QUERY,
    cluster: 'cluster-a',
    endpoints: [{ host: '10.0.0.9', port: 9090, healthy: true }],
  });
  assert.equal(summary.localRecovered, true);
  assert.equal(machine.getErrorCache(QUERY).length, 0);

  const local = await machine.resolve(QUERY);
  assert.equal(local.source, SOURCE_LOCAL);
  assert.equal(local.endpoints[0].host, '10.0.0.9');
});

test('本地恢复事件在仍无健康端点时不会误判为恢复', async () => {
  const { machine } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
    { host: '10.0.0.2', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  await machine.resolve(QUERY);
  const summary = await machine.handleEvent({
    type: EVENT_TYPES.ENDPOINT_HEALTHY,
    query: QUERY,
    cluster: 'cluster-a',
    endpoint: { host: '10.9.9.9', port: 8080 },
  });
  assert.equal(summary.localRecovered, false);
  assert.equal(machine.getFallbackIntervals(QUERY)[0].until, null);
});
