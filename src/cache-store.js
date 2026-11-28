import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

/**
 * 持久化缓存存储。
 *
 * 缓存文件是一份纯 JSON 快照，包含三类数据：
 * - entries：每个查询名一条缓存项（本地答案 / 远端回退 / 错误负缓存）；
 * - intervals：回退区间流水（正在进行的区间 until 为 null）；
 * - actions：恢复与切换动作流水。
 *
 * 注意：缓存中的远端回退答案始终带 expiresAt，到期后必须重新评估本地集群，
 * 不会被永久当作主答案（这正是本组件要修复的缓存缺陷）。
 */
export class CacheStore {
  /**
   * @param {string} filePath 缓存 JSON 文件路径，传入 ':memory:' 时只保留内存态、不落盘。
   */
  constructor(filePath) {
    this.filePath = filePath;
    this.entries = new Map();
    this.intervals = [];
    this.actions = [];
    this.#writeChain = Promise.resolve();
  }

  #writeChain;

  /**
   * 从磁盘加载缓存；文件不存在时返回空存储，文件损坏时抛出错误。
   */
  async load() {
    if (this.filePath === ':memory:') return this;
    let raw;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return this;
      throw error;
    }
    const snapshot = JSON.parse(raw);
    this.entries = new Map(Object.entries(snapshot.entries ?? {}));
    this.intervals = snapshot.intervals ?? [];
    this.actions = snapshot.actions ?? [];
    return this;
  }

  /**
   * 持久化当前快照。多次调用会被串行化，避免并发写造成文件截断。
   */
  async persist() {
    if (this.filePath === ':memory:') return;
    const snapshot = this.toJSON();
    this.#writeChain = this.#writeChain.then(async () => {
      await mkdir(dirname(this.filePath), { recursive: true });
      await writeFile(this.filePath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    });
    await this.#writeChain;
  }

  getEntry(query) {
    return this.entries.get(query);
  }

  setEntry(query, entry) {
    this.entries.set(query, entry);
  }

  deleteEntry(query) {
    return this.entries.delete(query);
  }

  addInterval(interval) {
    this.intervals.push(interval);
  }

  findOpenInterval(query) {
    return this.intervals.find((interval) => interval.query === query && interval.until === null);
  }

  addAction(action) {
    this.actions.push(action);
  }

  /**
   * 删除已到期的缓存项，返回被删除查询名与对应条目（可用于检查错误缓存清理）。
   */
  pruneExpired(nowMs) {
    const removed = [];
    for (const [query, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= nowMs) {
        removed.push([query, entry]);
        this.entries.delete(query);
      }
    }
    return removed;
  }

  toJSON() {
    return {
      version: 1,
      entries: Object.fromEntries(this.entries),
      intervals: this.intervals,
      actions: this.actions,
    };
  }
}
