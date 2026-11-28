# service-mesh-dns-cluster-first-fallback-validator
验证服务网格 DNS cluster-first 和回退行为

## 这是什么

一个纯模拟的服务网格 DNS 解析状态机，使用 Node.js（要求 `24.16.0`+，零第三方依赖）实现。
它根据输入的查询名、本地/远端端点、健康状态、缓存 TTL、fallback 策略和集群事件，
逐次计算解析结果，并把缓存、回退区间和恢复动作持久化到 JSON 文件。

## 重要说明：不发送任何真实 DNS 查询

本项目**完全不接入真实 DNS 协议**，不会向任何 DNS 服务器、kube-dns/CoreDNS、
操作系统 resolver 或网络端点发送报文，也不使用 `node:dns`、`dgram`、`net` 等网络模块。
所有“解析”都是在内存中的状态机里，依据调用方提供的拓扑与健康数据推导出来的，
因此可以在离线环境中确定性地验证 cluster-first 与回退缓存行为。

## 要修复的缓存缺陷

错误实现会把**一次跨集群回退的结果永久缓存为主答案**：即使本地集群后来恢复，
解析仍然返回远端地址。本状态机通过三条不变量修复该问题：

1. **cluster-first 固定优先级**：只要本地集群存在健康端点，永远返回本地答案。
2. **远端回退只带有限 TTL**：`remote` 条目到期即删除，下一次解析必须重新评估本地集群。
3. **事件驱动即时失效**：本地恢复事件（端点转健康、端点新增、服务新增）立即清除
   该查询的回退/错误缓存并关闭回退区间，无需等待 TTL。

## 目录结构

- `src/constants.js`：来源、策略、事件、动作等字符串常量。
- `src/topology.js`：`ServiceCatalog`，维护各集群中同名服务的端点与健康状态。
- `src/cache-store.js`：`CacheStore`，缓存项/回退区间/动作流水的 JSON 持久化。
- `src/state-machine.js`：`DnsResolutionStateMachine`，解析状态机主体。
- `test/`：基于 `node:test` 的 21 个用例。

## 解析状态机规则

对每次 `resolve(query)`，按顺序判断：

1. 存在未过期缓存 -> 直接返回（`cacheHit: true`）。
2. 本地集群有该服务且存在健康端点 -> 返回 `local` 答案，按 `ttlSeconds` 缓存；
   若该查询存在进行中的回退区间，则关闭区间并记录 `switch_back_to_local`。
3. 本地服务不存在（`local_service_absent`）或全部不健康（`local_all_unhealthy`）：
   - 策略 `never` -> 返回 `error`（`fallback_disabled`），写负缓存；
   - 策略 `automatic` -> 按 `remoteClusters` 顺序选第一个有健康端点的集群，
     返回 `remote` 答案并打开/复用回退区间；
   - 没有任何健康远端 -> 返回 `error`（`no_healthy_remote_cluster`），写负缓存。
4. 错误负缓存使用更短的 `negativeTtlSeconds`，避免长时间屏蔽恢复。

### 同名服务与多集群冲突

同一查询名可以在多个集群各自注册端点，拓扑按 `query -> cluster -> endpoint` 三层
`Map` 隔离。本地集群健康时远端同名服务永远不会被选用；本地故障时严格按
`remoteClusters` 数组顺序故障切换。

## 快速上手

```js
import { DnsResolutionStateMachine, EVENT_TYPES } from './src/index.js';

let now = 1_700_000_000_000;
const sm = await DnsResolutionStateMachine.create({
  cacheFile: './data/dns-cache.json',
  localCluster: 'cluster-a',
  remoteClusters: ['cluster-b', 'cluster-c'],
  ttlSeconds: 30,
  negativeTtlSeconds: 5,
  fallbackPolicy: 'automatic',
  now: () => now, // 注入时钟，便于测试；默认 Date.now
});

// 声明端点与健康状态（也可通过 initialTopology 一次性传入）
sm.catalog.upsertService('orders.svc', 'cluster-a', [
  { host: '10.0.0.1', port: 8080, healthy: false },
]);
sm.catalog.upsertService('orders.svc', 'cluster-b', [
  { host: '10.1.0.1', port: 8080, healthy: true },
]);

const fallback = await sm.resolve('orders.svc');
// -> { source: 'remote', cluster: 'cluster-b', reason: 'local_all_unhealthy', ... }

// 本地端点恢复：事件立即失效回退缓存并关闭回退区间
await sm.handleEvent({
  type: EVENT_TYPES.ENDPOINT_HEALTHY,
  query: 'orders.svc',
  cluster: 'cluster-a',
  endpoint: { host: '10.0.0.1', port: 8080 },
});

const local = await sm.resolve('orders.svc'); // -> { source: 'local', cluster: 'cluster-a' }
```

### 主要 API

- `DnsResolutionStateMachine.create(options)`：异步工厂，创建并从磁盘恢复缓存。
  `cacheFile` 缺省或传 `':memory:'` 时只保留内存态。
- `resolve(query, overrides?)`：执行一次解析并持久化；`overrides` 可临时覆盖
  `fallbackPolicy`、`ttlSeconds`、`negativeTtlSeconds`。
- `handleEvent(event)`：应用集群事件并精确失效缓存，返回
  `{ localRecovered, invalidated, actions }` 摘要。
- `getFallbackIntervals(query)`：回退区间列表，进行中的区间 `until` 为 `null`。
- `getErrorCache(query?)`：当前仍在负缓存 TTL 内的错误条目。
- `getActions(query?)`：恢复/切换动作流水（回退、缓存失效、切回本地等）。
- `pruneExpired()`：主动清理所有到期缓存项并持久化，返回被清理明细。
- `persist()`：立即写入缓存快照。

### 支持的集群事件

`endpoint_healthy`、`endpoint_unhealthy`、`endpoint_added`、`endpoint_removed`、
`service_added`、`service_removed`。事件统一包含 `type`、`query`、`cluster`，
端点事件附带 `endpoint`，服务新增事件可附带 `endpoints`。

## 持久化格式

缓存文件为单个 JSON 对象：

- `entries`：以查询名为键的缓存项，字段包含 `source`（`local`/`remote`/`error`）、
  `cluster`、`endpoints`、`error`、`ttlSeconds`、`resolvedAt`、`expiresAt`、
  `reason`、`intervalId`。
- `intervals`：回退区间流水（`from`/`until` 时间戳、原因、涉及集群）。
- `actions`：恢复动作流水。

进程重启后通过 `create()` 自动恢复，进行中的回退区间可在新进程中被本地恢复事件关闭。

## 测试

```bash
node --test
# 或
npm test
```

覆盖场景：

- 本地恢复：端点转健康/服务新增后立即切回本地、回退区间关闭、误恢复保护；
- TTL：本地与远端正向缓存到期重评估、错误负缓存独立 TTL、`pruneExpired` 清理；
- 多集群冲突：同名服务隔离、远端优先级、故障切换、远端失联事件失效缓存；
- 策略：`never` 策略与单次 `overrides` 不跨解析泄漏；
- 持久化：JSON 落盘、跨进程缓存命中与回退区间恢复、共享存储。

同时包含一条专门的回归用例，断言“回退答案不会被永久当成主答案”。
