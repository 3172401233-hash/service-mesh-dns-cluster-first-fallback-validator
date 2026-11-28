import { EVENT_TYPES } from './constants.js';

/**
 * 服务拓扑目录：维护每个查询名在各集群中的端点及其健康状态。
 *
 * 该组件只保存“集群当前的真实状态”，不持有任何 DNS 缓存。
 * 集群事件通过 {@link ServiceCatalog#applyEvent} 驱动状态变更，
 * 状态机再根据这些状态决定 cluster-first 解析与回退。
 */
export class ServiceCatalog {
  /**
   * @param {object} [initial]
   * @param {Record<string, {cluster: string, endpoints: Array<{host: string, port?: number, healthy?: boolean}>}>} [initial.services]
   *        以查询名为键的初始拓扑。
   */
  constructor(initial = {}) {
    /** @type {Map<string, Map<string, Map<string, {host: string, port?: number, healthy: boolean}>>>} */
    this.services = new Map();
    for (const [query, config] of Object.entries(initial.services ?? {})) {
      this.upsertService(query, config.cluster, config.endpoints);
    }
  }

  endpointKey(endpoint) {
    const port = endpoint.port ?? 0;
    return `${endpoint.host}#${port}`;
  }

  serviceMap(query) {
    return this.services.get(query);
  }

  clusterMap(query, cluster) {
    return this.services.get(query)?.get(cluster);
  }

  /**
   * 新增或整体替换某集群中某服务的端点集合。
   */
  upsertService(query, cluster, endpoints = []) {
    let clusters = this.services.get(query);
    if (!clusters) {
      clusters = new Map();
      this.services.set(query, clusters);
    }
    const map = new Map();
    for (const endpoint of endpoints) {
      map.set(this.endpointKey(endpoint), {
        host: endpoint.host,
        ...(endpoint.port !== undefined ? { port: endpoint.port } : {}),
        healthy: endpoint.healthy ?? true,
      });
    }
    clusters.set(cluster, map);
    return this;
  }

  removeService(query, cluster) {
    const clusters = this.services.get(query);
    if (!clusters) return false;
    const removed = clusters.delete(cluster);
    if (clusters.size === 0) this.services.delete(query);
    return removed;
  }

  addEndpoint(query, cluster, endpoint) {
    let clusters = this.services.get(query);
    if (!clusters) {
      clusters = new Map();
      this.services.set(query, clusters);
    }
    let endpoints = clusters.get(cluster);
    if (!endpoints) {
      endpoints = new Map();
      clusters.set(cluster, endpoints);
    }
    endpoints.set(this.endpointKey(endpoint), {
      host: endpoint.host,
      ...(endpoint.port !== undefined ? { port: endpoint.port } : {}),
      healthy: endpoint.healthy ?? true,
    });
    return this;
  }

  removeEndpoint(query, cluster, endpoint) {
    return Boolean(this.clusterMap(query, cluster)?.delete(this.endpointKey(endpoint)));
  }

  setHealth(query, cluster, endpoint, healthy) {
    const record = this.clusterMap(query, cluster)?.get(this.endpointKey(endpoint));
    if (!record) return false;
    record.healthy = healthy;
    return true;
  }

  listEndpoints(query, cluster, healthyOnly = false) {
    const map = this.clusterMap(query, cluster);
    if (!map) return [];
    return [...map.values()].filter((endpoint) => !healthyOnly || endpoint.healthy);
  }

  hasService(query, cluster) {
    return this.clusterMap(query, cluster) !== undefined;
  }

  hasHealthyEndpoint(query, cluster) {
    return this.listEndpoints(query, cluster, true).length > 0;
  }

  /**
   * 应用一个集群事件并返回实际生效的变更类型。
   * 对未知事件类型会抛出错误，避免调用方误以为事件已被处理。
   */
  applyEvent(event) {
    const { type, query, cluster, endpoint } = event;
    switch (type) {
      case EVENT_TYPES.SERVICE_ADDED:
        this.upsertService(query, cluster, event.endpoints ?? []);
        break;
      case EVENT_TYPES.SERVICE_REMOVED:
        this.removeService(query, cluster);
        break;
      case EVENT_TYPES.ENDPOINT_ADDED:
        this.addEndpoint(query, cluster, endpoint);
        break;
      case EVENT_TYPES.ENDPOINT_REMOVED:
        this.removeEndpoint(query, cluster, endpoint);
        break;
      case EVENT_TYPES.ENDPOINT_HEALTHY:
        this.setHealth(query, cluster, endpoint, true);
        break;
      case EVENT_TYPES.ENDPOINT_UNHEALTHY:
        this.setHealth(query, cluster, endpoint, false);
        break;
      default:
        throw new Error(`未知集群事件类型: ${type}`);
    }
    return type;
  }
}
