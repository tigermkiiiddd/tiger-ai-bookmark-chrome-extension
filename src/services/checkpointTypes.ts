/**
 * 全量检查点类型定义
 */

/** 快照负载：主库 kv 全量记录 + localStorage 全量键值 */
export interface FullCheckpointPayload {
  /** IndexedDB 主库（TIGERMARKIII / kv store）的全量键值 */
  idb: Record<string, unknown>;
  /** localStorage 全量键值（值为字符串） */
  localStorage: Record<string, string>;
}

/** 检查点统计信息 */
export interface FullCheckpointStats {
  bookmarkCount: number;
  screenshotCount: number;
  tagCount: number;
  categoryCount: number;
  graveyardCount: number;
  /** 主库 kv 键数量 */
  idbKeyCount: number;
  /** localStorage 键数量 */
  localStorageKeyCount: number;
}

/** 检查点元信息（不含负载，列表展示用） */
export interface FullCheckpointMeta {
  id: string;
  /** 格式版本（当前 2；历史导出文件为 1 或无版本号） */
  formatVersion: number;
  createdAt: number;
  label: string;
  source: 'manual' | 'auto' | 'import';
  sizeBytes: number;
  stats: FullCheckpointStats;
}

/** 导出文件的完整结构 */
export interface FullCheckpointFile {
  format: 'tigermark-full-checkpoint';
  formatVersion: number;
  meta: Omit<FullCheckpointMeta, 'id'> & { id?: string };
  payload: FullCheckpointPayload;
}

/** 兼容 v1 旧版检查点（storage.createCheckpoint 旧实现的结构） */
export interface LegacyCheckpointFile {
  checkpointVersion?: number;
  checkpointDate?: number;
  bookmarks?: unknown[];
  tags?: unknown[];
  categories?: unknown[];
  settings?: unknown;
  graveyard?: unknown[];
  [key: string]: unknown;
}
