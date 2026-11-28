import {
  ACTION_HISTORY_LIMIT,
  ACTION_TYPES,
  DEFAULT_NEGATIVE_TTL_SECONDS,
  DEFAULT_TTL_SECONDS,
  EVENT_TYPES,
  LOCAL_ABSENT,
  LOCAL_ALL_UNHEALTHY,
  POLICY_AUTOMATIC,
  SOURCE_ERROR,
  SOURCE_LOCAL,
  SOURCE_REMOTE,
} from './constants.js';
import { CacheStore } from './cache-store.js';
import { ServiceCatalog } from './topology.js';

/**
 * DNS 解析状态机（纯模拟，不发送任何真实 DNS 查询）。
 *
 * 解析优先级固定为 cluster-first：
 * 1. 本地集群存在健康端点 -> 本地答案；
 * 2. 本地服务不存在或全部不健康，且策略为 automatic -> 按优先级选远端集群回退；
 * 3. 远端也不可用 -> 错误答案并写入负缓存。
 *
 * 关键不变量：远端回退结果只按其 TTL 临时缓存；本地集群一旦恢复，
 * 回退缓存立即失效并切回本地，杜绝“一次回退被永久当成主答案”的缺陷。
 */
export class DnsResolutionStateMachine {
  /**
   * @param {object} options
   * @param {string} options.localCluster 本地集群名称。
   * @param {string[]} options.remoteClusters 远端集群，数组顺序即故障切换优先级。
   * @param {string} [options.cacheFile] 持久化缓存文件路径，默认 ':memory:' 只存内存。
   * @param {CacheStore} [options.store] 直接注入存储（测试用），优先于 cacheFile。
   * @param {ServiceCatalog} [options.catalog] 直接注入拓扑目录。
   * @param {object} [options.initialTopology] 未注入 catalog 时使用的初始拓扑。
   * @param {number} [options.ttlSeconds=30] 正向答案默认 TTL。
   * @param {number} [options.negativeTtlSeconds=5] 错误负缓存默认 TTL。
   * @param {'automatic'|'never'} [options.fallbackPolicy='automatic'] 回退策略。
   * @param {() => number} [options.now] 毫秒时间戳时钟，默认 Date.now。
   */
  constructor(options = {}) {
    if (!options.localCluster) throw new Error('localCluster 为必填项');
    this.localCluster = options.localCluster;
    this.remoteClusters = [...(options.remoteClusters ?? [])];
    this.ttlSeconds = options.ttlSeconds ?? DEFAULT_TTL_SECONDS;
    this.negativeTtlSeconds = options.negativeTtlSeconds ?? DEFAULT_NEGATIVE_TTL_SECONDS;
    this.fallbackPolicy = options.fallbackPolicy ?? POLICY_AUTOMATIC;
    this.now = options.now ?? (() => Date.now());
    this.store = options.store ?? new CacheStore(options.cacheFile ?? ':memory:');
    this.catalog = options.catalog ?? new ServiceCatalog(options.initialTopology ?? {});
  }

  /** 工厂方法：创建状态机并从磁盘恢复缓存（回退区间等状态跨进程保留）。 */
  static async create(options = {}) {
    const machine = new DnsResolutionStateMachine(options);
    await machine.store.load();
    return machine;
  }

  get time() {
    return this.now();
  }

  /**
   * 执行一次解析并更新缓存。
   * @param {string} query 查询名（如 svc.default.svc.cluster.local）。
   * @param {object} [overrides] 单次解析覆盖项。
   * @param {'automatic'|'never'} [overrides.fallbackPolicy] 覆盖回退策略。
   * @param {number} [overrides.ttlSeconds] 覆盖正向 TTL。
   * @param {number} [overrides.negativeTtlSeconds] 覆盖负缓存 TTL。
   */
  async resolve(query, overrides = {}) {
    const policy = overrides.fallbackPolicy ?? this.fallbackPolicy;
    const ttlSeconds = overrides.ttlSeconds ?? this.ttlSeconds;
    const negativeTtlSeconds = overrides.negativeTtlSeconds ?? this.negativeTtlSeconds;
    const now = this.time;

    const cached = this.store.getEntry(query);
    if (cached) {
      if (cached.expiresAt === null || cached.expiresAt > now) {
        const cachedResult = this.#cachedResult(query, cached);
        await this.store.persist();
        return cachedResult;
      }
      this.store.deleteEntry(query);
    }

    if (this.catalog.hasService(query, this.localCluster)) {
      const healthy = this.catalog.listEndpoints(query, this.localCluster, true);
      if (healthy.length > 0) {
          const localResult = this.#answerLocal(query, healthy, ttlSeconds);
        await this.store.persist();
        return localResult;
      }
        const downResult = this.#handleLocalDown(
        query,
        LOCAL_ALL_UNHEALTHY,
        policy,
        ttlSeconds,
        negativeTtlSeconds,
      );
      await this.store.persist();
      return downResult;
    }
      const absentResult = this.#handleLocalDown(
      query,
      LOCAL_ABSENT,
      policy,
      ttlSeconds,
      negativeTtlSeconds,
    );
    await this.store.persist();
    return absentResult;
  }

  #cachedResult(query, entry) {
    return {
      query,
      source: entry.source,
      cluster: entry.cluster,
      endpoints: entry.endpoints,
      error: entry.error ?? null,
      cacheHit: true,
      stale: false,
      ttlSeconds: entry.ttlSeconds,
      expiresAt: entry.expiresAt,
      reason: entry.reason ?? null,
      intervalId: entry.intervalId ?? null,
      resolvedAt: entry.resolvedAt,
    };
  }

  #answerLocal(query, endpoints, ttlSeconds) {
    const now = this.time;
    const openInterval = this.store.findOpenInterval(query);
    let intervalId = null;
    if (openInterval) {
      openInterval.until = now;
      intervalId = openInterval.id;
      this.#recordAction(ACTION_TYPES.SWITCH_BACK_LOCAL, query, {
        cluster: this.localCluster,
        intervalId,
      });
    }
    const entry = {
      query,
      source: SOURCE_LOCAL,
      cluster: this.localCluster,
      endpoints: endpoints.map(({ host, port }) =>
        port === undefined ? { host } : { host, port },
      ),
      error: null,
      ttlSeconds,
      resolvedAt: now,
      expiresAt: now + ttlSeconds * 1000,
      reason: null,
      ...(intervalId ? { intervalId } : {}),
    };
    this.store.setEntry(query, entry);
    return this.#freshResult(entry, false);
  }

  #handleLocalDown(query, reason, policy, ttlSeconds, negativeTtlSeconds) {
    if (policy !== POLICY_AUTOMATIC) {
      return this.#answerError(query, reason, negativeTtlSeconds, 'fallback_disabled');
    }

    for (const cluster of this.remoteClusters) {
      if (!this.catalog.hasService(query, cluster)) continue;
      const healthy = this.catalog.listEndpoints(query, cluster, true);
      if (healthy.length === 0) continue;
      return this.#answerRemote(query, cluster, healthy, reason, ttlSeconds);
    }

    return this.#answerError(query, reason, negativeTtlSeconds, 'no_healthy_remote_cluster');
  }

  #answerRemote(query, cluster, endpoints, reason, ttlSeconds) {
    const now = this.time;
    let interval = this.store.findOpenInterval(query);
    if (!interval) {
      interval = {
        id: `fb-${query}-${now}`,
        query,
        localCluster: this.localCluster,
        remoteCluster: cluster,
        from: now,
        until: null,
        reason,
      };
      this.store.addInterval(interval);
    }
    const entry = {
      query,
      source: SOURCE_REMOTE,
      cluster,
      endpoints: endpoints.map(({ host, port }) =>
        port === undefined ? { host } : { host, port },
      ),
      error: null,
      ttlSeconds,
      resolvedAt: now,
      // 远端回退永远是有限 TTL，TTL 到期后重新评估本地集群。
      expiresAt: now + ttlSeconds * 1000,
      reason,
      intervalId: interval.id,
    };
    this.store.setEntry(query, entry);
    this.#recordAction(ACTION_TYPES.REMOTE_FAILOVER, query, {
      cluster,
      reason,
      intervalId: interval.id,
    });
    return this.#freshResult(entry, false);
  }

  #answerError(query, reason, negativeTtlSeconds, errorCode) {
    const now = this.time;
    const entry = {
      query,
      source: SOURCE_ERROR,
      cluster: null,
      endpoints: [],
      error: {
        code: errorCode,
        message: this.#errorMessage(errorCode, reason),
      },
      ttlSeconds: negativeTtlSeconds,
      resolvedAt: now,
      expiresAt: now + negativeTtlSeconds * 1000,
      reason,
      intervalId: null,
    };
    this.store.setEntry(query, entry);
    this.#recordAction(ACTION_TYPES.NEGATIVE_CACHE, query, {
      code: errorCode,
      reason,
    });
    return this.#freshResult(entry);
  }

  #errorMessage(errorCode, reason) {
    if (errorCode === 'fallback_disabled') {
      return `本地集群不可用（${reason}）且回退策略为 never`;
    }
    return `本地集群不可用（${reason}）且无健康远端集群`;
  }

  #freshResult(entry) {
    return {
      query: entry.query,
      source: entry.source,
      cluster: entry.cluster,
      endpoints: entry.endpoints,
      error: entry.error,
      cacheHit: false,
      stale: false,
      ttlSeconds: entry.ttlSeconds,
      expiresAt: entry.expiresAt,
      reason: entry.reason,
      intervalId: entry.intervalId,
      resolvedAt: entry.resolvedAt,
    };
  }

  #recordAction(type, query, detail = {}) {
    const action = { type, query, at: this.time, ...detail };
    this.store.addAction(action);
    if (this.store.actions.length > ACTION_HISTORY_LIMIT) {
      this.store.actions.splice(0, this.store.actions.length - ACTION_HISTORY_LIMIT);
    }
    return action;
  }

  /**
   * 应用集群事件，先更新拓扑，再按事件影响精确失效缓存。
   * 本地恢复事件会立即清掉远端回退/错误缓存并关闭回退区间。
   * @returns {Promise<object>} 事件处理摘要（含失效信息与恢复动作）。
   */
  async handleEvent(event) {
    const { type, query, cluster } = event;
    this.catalog.applyEvent(event);
    const now = this.time;
    const invalidated = [];
    const actions = [];

    const entry = this.store.getEntry(query);
    const invalidate = (actionType) => {
      if (!entry) return;
      invalidated.push({ source: entry.source, cluster: entry.cluster });
      this.store.deleteEntry(query);
      actions.push(this.#recordAction(actionType, query, { cluster: entry.cluster }));
    };

    const localRecovered =
      cluster === this.localCluster &&
      (type === EVENT_TYPES.ENDPOINT_HEALTHY ||
        type === EVENT_TYPES.ENDPOINT_ADDED ||
        type === EVENT_TYPES.SERVICE_ADDED) &&
      this.catalog.hasHealthyEndpoint(query, this.localCluster);

    if (localRecovered) {
      if (entry?.source === SOURCE_REMOTE) invalidate(ACTION_TYPES.INVALIDATE_FALLBACK);
      if (entry?.source === SOURCE_ERROR) invalidate(ACTION_TYPES.INVALIDATE_ERROR);
      if (entry?.source === SOURCE_LOCAL) invalidate(ACTION_TYPES.INVALIDATE_LOCAL);

      const openInterval = this.store.findOpenInterval(query);
      if (openInterval) {
        openInterval.until = now;
        actions.push(
          this.#recordAction(ACTION_TYPES.SWITCH_BACK_LOCAL, query, {
            cluster: this.localCluster,
            intervalId: openInterval.id,
            trigger: 'cluster_event',
          }),
        );
      }
    } else if (cluster === this.localCluster) {
      if (type === EVENT_TYPES.SERVICE_REMOVED || type === EVENT_TYPES.ENDPOINT_REMOVED) {
        if (entry) invalidate(ACTION_TYPES.INVALIDATE_LOCAL);
      } else if (type === EVENT_TYPES.ENDPOINT_UNHEALTHY) {
        const stillHealthy = this.catalog.hasHealthyEndpoint(query, this.localCluster);
        if (!stillHealthy && entry) invalidate(ACTION_TYPES.INVALIDATE_LOCAL);
      }
    } else if (entry?.source === SOURCE_REMOTE && entry.cluster === cluster) {
      if (
        type === EVENT_TYPES.SERVICE_REMOVED ||
        type === EVENT_TYPES.ENDPOINT_REMOVED ||
        type === EVENT_TYPES.ENDPOINT_UNHEALTHY
      ) {
        const stillHealthy = this.catalog.hasHealthyEndpoint(query, cluster);
        if (!stillHealthy) invalidate(ACTION_TYPES.INVALIDATE_FALLBACK);
      }
    }

    await this.store.persist();
    return {
      event: { ...event },
      appliedAt: now,
      localRecovered,
      invalidated,
      actions,
    };
  }

  /** 回退区间流水（含进行中 until=null 与已关闭区间）。 */
  getFallbackIntervals(query) {
    const intervals = this.store.intervals.filter((interval) => interval.query === query);
    return intervals.map((interval) => ({ ...interval }));
  }

  /** 当前仍在 TTL 内的错误（负）缓存；传入 query 时只看该查询。 */
  getErrorCache(query) {
    const now = this.time;
    const errors = [];
    for (const [entryQuery, entry] of this.store.entries) {
      if (entry.source !== SOURCE_ERROR) continue;
      if (query && entryQuery !== query) continue;
      if (entry.expiresAt > now) errors.push({ ...entry });
    }
    return errors;
  }

  /** 恢复/切换动作流水，可按查询名过滤。 */
  getActions(query) {
    return this.store.actions
      .filter((action) => !query || action.query === query)
      .map((action) => ({ ...action }));
  }

  /** 清理已过期缓存项并持久化，返回被清理的条目。 */
  async pruneExpired() {
    const removed = this.store.pruneExpired(this.time);
    await this.store.persist();
    return removed.map(([query, entry]) => ({ query, ...entry }));
  }

  /** 立即持久化当前缓存快照。 */
  async persist() {
    await this.store.persist();
  }
}
