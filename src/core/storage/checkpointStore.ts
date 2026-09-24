/**
 * 全量检查点仓库 - 独立 IndexedDB 数据库
 *
 * 与主业务库 TIGERMARKIII 完全分离：
 * 主库被清空/损坏时，检查点记录仍然完好，可用于恢复。
 * 仅存放检查点元信息与快照负载，不承载任何业务数据。
 */

export const CHECKPOINT_DB_NAME = 'TIGERMARKIII_CHECKPOINTS';
const CHECKPOINT_DB_VERSION = 2;
const CHECKPOINT_STORE = 'checkpoints';
/** 小型键值存储：目前存放备份文件夹句柄（FileSystemDirectoryHandle 可结构化克隆） */
const KV_STORE = 'kv';

import type { FullCheckpointMeta, FullCheckpointPayload } from '../../services/checkpointTypes';

/** 检查点完整记录：元信息 + 快照负载 */
export interface CheckpointRecord extends FullCheckpointMeta {
  payload: FullCheckpointPayload;
}

class CheckpointStore {
  private db: IDBDatabase | null = null;
  private initPromise: Promise<void> | null = null;

  async init(): Promise<void> {
    if (this.db) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(CHECKPOINT_DB_NAME, CHECKPOINT_DB_VERSION);

      request.onerror = () => {
        this.initPromise = null;
        reject(request.error ?? new Error('Checkpoint IndexedDB open failed'));
      };

      request.onsuccess = () => {
        this.db = request.result;
        resolve();
      };

      request.onupgradeneeded = (event) => {
        const db = (event.target as IDBOpenDBRequest).result;
        if (!db.objectStoreNames.contains(CHECKPOINT_STORE)) {
          const store = db.createObjectStore(CHECKPOINT_STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(KV_STORE)) {
          db.createObjectStore(KV_STORE);
        }
      };
    });

    return this.initPromise;
  }

  private async ensureDB(): Promise<IDBDatabase> {
    await this.init();
    if (!this.db) throw new Error('Checkpoint IndexedDB not initialized');
    return this.db;
  }

  private wrap<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  private txDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async put(record: CheckpointRecord): Promise<void> {
    const db = await this.ensureDB();
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
    tx.objectStore(CHECKPOINT_STORE).put(record);
    await this.txDone(tx);
  }

  async get(id: string): Promise<CheckpointRecord | undefined> {
    const db = await this.ensureDB();
    const tx = db.transaction(CHECKPOINT_STORE, 'readonly');
    return this.wrap(tx.objectStore(CHECKPOINT_STORE).get(id));
  }

  /** 元信息列表（不含负载），按创建时间倒序 */
  async listMeta(): Promise<FullCheckpointMeta[]> {
    const db = await this.ensureDB();
    const tx = db.transaction(CHECKPOINT_STORE, 'readonly');
    const store = tx.objectStore(CHECKPOINT_STORE);
    const all = await this.wrap(store.getAll() as IDBRequest<CheckpointRecord[]>);
    return all
      .map((record): FullCheckpointMeta => ({
        id: record.id,
        formatVersion: record.formatVersion,
        createdAt: record.createdAt,
        label: record.label,
        source: record.source,
        sizeBytes: record.sizeBytes,
        stats: record.stats,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async delete(id: string): Promise<void> {
    const db = await this.ensureDB();
    const tx = db.transaction(CHECKPOINT_STORE, 'readwrite');
    tx.objectStore(CHECKPOINT_STORE).delete(id);
    await this.txDone(tx);
  }

  async count(): Promise<number> {
    const db = await this.ensureDB();
    const tx = db.transaction(CHECKPOINT_STORE, 'readonly');
    return this.wrap(tx.objectStore(CHECKPOINT_STORE).count());
  }

  // ==================== kv（存放文件夹句柄等） ====================

  async kvGet<T = unknown>(key: string): Promise<T | undefined> {
    const db = await this.ensureDB();
    const tx = db.transaction(KV_STORE, 'readonly');
    return this.wrap(tx.objectStore(KV_STORE).get(key) as IDBRequest<T>);
  }

  async kvSet(key: string, value: unknown): Promise<void> {
    const db = await this.ensureDB();
    const tx = db.transaction(KV_STORE, 'readwrite');
    tx.objectStore(KV_STORE).put(value, key);
    await this.txDone(tx);
  }

  async kvDelete(key: string): Promise<void> {
    const db = await this.ensureDB();
    const tx = db.transaction(KV_STORE, 'readwrite');
    tx.objectStore(KV_STORE).delete(key);
    await this.txDone(tx);
  }
}

export const checkpointStore = new CheckpointStore();
