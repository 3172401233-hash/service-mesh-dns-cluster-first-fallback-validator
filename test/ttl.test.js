import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_ERROR, SOURCE_LOCAL, SOURCE_REMOTE, POLICY_NEVER } from '../src/index.js';
import { createMachine, QUERY } from './helpers.js';

test('本地答案在 TTL 内命中缓存，到期后重新解析', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 30 });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: true },
  ]);

  const first = await machine.resolve(QUERY);
  assert.equal(first.source, SOURCE_LOCAL);
  assert.equal(first.cacheHit, false);

  clock.advance(29_999);
  const hit = await machine.resolve(QUERY);
  assert.equal(hit.cacheHit, true);
  assert.equal(hit.source, SOURCE_LOCAL);

  clock.advance(2);
  const expired = await machine.resolve(QUERY);
  assert.equal(expired.cacheHit, false);
  assert.equal(expired.source, SOURCE_LOCAL);
});

test('远端回退缓存 TTL 到期后必须重新评估，不能永久顶替本地', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 10 });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const fallback = await machine.resolve(QUERY);
  assert.equal(fallback.source, SOURCE_REMOTE);
  assert.equal(fallback.expiresAt - fallback.resolvedAt, 10_000);

  clock.advance(10_001);
  machine.catalog.setHealth(QUERY, 'cluster-a', { host: '10.0.0.1', port: 8080 }, true);
  const reevaluated = await machine.resolve(QUERY);
  assert.equal(reevaluated.source, SOURCE_LOCAL);
});

test('错误负缓存按更短的 negativeTtlSeconds 过期', async () => {
  const { machine, clock } = await createMachine({
    remoteClusters: [],
    negativeTtlSeconds: 5,
  });

  const error = await machine.resolve(QUERY);
  assert.equal(error.source, SOURCE_ERROR);
  assert.equal(error.ttlSeconds, 5);
  assert.equal(machine.getErrorCache(QUERY).length, 1);

  clock.advance(4_999);
  const cachedError = await machine.resolve(QUERY);
  assert.equal(cachedError.cacheHit, true);
  assert.equal(cachedError.source, SOURCE_ERROR);

  clock.advance(2);
  assert.equal(machine.getErrorCache(QUERY).length, 0);

  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: true },
  ]);
  const recovered = await machine.resolve(QUERY);
  assert.equal(recovered.source, SOURCE_LOCAL);
});

test('pruneExpired 清理所有到期缓存项并返回明细', async () => {
  const { machine, clock } = await createMachine({ ttlSeconds: 30, negativeTtlSeconds: 5 });
  machine.catalog.upsertService('short.error.svc', 'cluster-a', [
    { host: '10.0.0.1', healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.2', healthy: true },
  ]);

  await machine.resolve('short.error.svc');
  await machine.resolve(QUERY);

  clock.advance(6_000);
  const removed = await machine.pruneExpired();
  assert.equal(removed.length, 1);
  assert.equal(removed[0].query, 'short.error.svc');
  assert.equal(removed[0].source, SOURCE_ERROR);
  assert.equal(machine.store.getEntry('short.error.svc'), undefined);
  assert.notEqual(machine.store.getEntry(QUERY), undefined);
});

test('fallback 策略为 never 时本地不可用直接返回错误，不查询远端', async () => {
  const { machine } = await createMachine({ fallbackPolicy: POLICY_NEVER });
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const result = await machine.resolve(QUERY);
  assert.equal(result.source, SOURCE_ERROR);
  assert.equal(result.error.code, 'fallback_disabled');
  assert.equal(machine.getFallbackIntervals(QUERY).length, 0);
});

test('单次解析可通过 overrides 临时禁用回退，不改变默认策略', async () => {
  const { machine, clock } = await createMachine();
  machine.catalog.upsertService(QUERY, 'cluster-a', [
    { host: '10.0.0.1', port: 8080, healthy: false },
  ]);
  machine.catalog.upsertService(QUERY, 'cluster-b', [
    { host: '10.1.0.1', port: 8080, healthy: true },
  ]);

  const denied = await machine.resolve(QUERY, { fallbackPolicy: POLICY_NEVER });
  assert.equal(denied.source, SOURCE_ERROR);

  clock.advance(6_000);
  const allowed = await machine.resolve(QUERY);
  assert.equal(allowed.source, SOURCE_REMOTE);
});
