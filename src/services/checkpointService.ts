/**
 * 全量检查点服务
 *
 * 覆盖范围（真正的"全量"）：
 * - IndexedDB 主库 TIGERMARKIII / kv store 的所有键值
 *   （书签【含截图 imagePreviewUrl dataUrl】、标签、tagStats、分类、设置、
 *    回收站、链接检查进度、AI 归档队列等一切业务数据）
 * - localStorage 全部键值（zustand UI 状态 tigermark-store、AI 归档断点等）
 *
 * 检查点存放在独立数据库 TIGERMARKIII_CHECKPOINTS 中，
 * 主库被清空后检查点仍在，可直接恢复。
 */

import { indexedDBStorage } from '../core/storage/indexeddb';
import { checkpointStore } from '../core/storage/checkpointStore';
import type {
  FullCheckpointMeta,
  FullCheckpointPayload,
  FullCheckpointStats,
  FullCheckpointFile,
} from './checkpointTypes';
import type { Bookmark } from '../types/index';

export const FULL_CHECKPOINT_FORMAT_VERSION = 2;

/** 最多保留的检查点数量（超出后自动淘汰最旧的） */
export const MAX_CHECKPOINTS = 10;

export class CheckpointService {
  // ==================== 创建 ====================

  /**
   * 创建全量检查点快照。
   * @param label 可选备注
   * @param source 来源：手动备份 / 自动（恢复前快照）/ 导入
   */
  async create(
    label?: string,
    source: FullCheckpointMeta['source'] = 'manual'
  ): Promise<FullCheckpointMeta> {
    const payload = await this.snapshotCurrent();
    const sizeBytes = this.estimateSize(payload);
    const stats = this.computeStats(payload);

    const meta: FullCheckpointMeta = {
      id: `cp_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      formatVersion: FULL_CHECKPOINT_FORMAT_VERSION,
      createdAt: Date.now(),
      label: label?.trim() || this.defaultLabel(source),
      source,
      sizeBytes,
      stats,
    };

    await checkpointStore.put({ ...meta, payload });
    await this.pruneOld();

    return { ...meta };
  }

  // ==================== 查询 ====================

  async list(): Promise<FullCheckpointMeta[]> {
    return checkpointStore.listMeta();
  }

  async get(id: string): Promise<{ meta: FullCheckpointMeta; payload: FullCheckpointPayload } | null> {
    const record = await checkpointStore.get(id);
    if (!record) return null;
    const { payload, ...meta } = record;
    return { meta, payload };
  }

  // ==================== 删除 ====================

  async delete(id: string): Promise<void> {
    await checkpointStore.delete(id);
  }

  // ==================== 恢复 ====================

  /**
   * 从检查点恢复：先用当前状态自动创建一份"恢复前备份"，
   * 然后清空主库 kv 与 localStorage 并写入快照。
   * 返回恢复前备份的元信息（供 UI 展示回退入口）。
   */
  async restore(id: string): Promise<FullCheckpointMeta | null> {
    const record = await checkpointStore.get(id);
    if (!record) throw new Error(`检查点不存在: ${id}`);

    // 恢复前自动备份当前状态，防止误恢复无法回退
    let preRestoreMeta: FullCheckpointMeta | null = null;
    try {
      preRestoreMeta = await this.create(undefined, 'auto');
    } catch (error) {
      console.error('[Checkpoint] 恢复前自动备份失败，继续恢复:', error);
    }

    await this.applyPayload(record.payload);
    return preRestoreMeta;
  }

  /** 直接应用快照负载（清空后写入） */
  async applyPayload(payload: FullCheckpointPayload): Promise<void> {
    await indexedDBStorage.clear();
    if (payload.idb && Object.keys(payload.idb).length > 0) {
      await indexedDBStorage.set(payload.idb);
    }

    if (typeof localStorage !== 'undefined') {
      localStorage.clear();
      if (payload.localStorage) {
        for (const [key, value] of Object.entries(payload.localStorage)) {
          try {
            localStorage.setItem(key, value);
          } catch (error) {
            console.warn(`[Checkpoint] 写入 localStorage 失败（跳过）: ${key}`, error);
          }
        }
      }
    }
  }

  // ==================== 导出 / 导入 ====================

  /** 导出为可保存的 JSON 文件内容 */
  async exportToFileJson(id: string): Promise<string> {
    const record = await checkpointStore.get(id);
    if (!record) throw new Error(`检查点不存在: ${id}`);
    const { payload, ...meta } = record;
    const file: FullCheckpointFile = {
      format: 'tigermark-full-checkpoint',
      formatVersion: FULL_CHECKPOINT_FORMAT_VERSION,
      meta,
      payload,
    };
    return JSON.stringify(file, null, 2);
  }

  /**
   * 解析导入的检查点文件内容（支持 v2 全量格式与 v1 旧格式/纯导出格式），
   * 校验通过后作为新记录存入列表。返回新记录元信息。
   */
  async importFromText(text: string, label?: string): Promise<FullCheckpointMeta> {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('不是有效的 JSON 文件');
    }

    const { payload, stats } = this.normalizeToPayload(data);
    const imported = data as { meta?: { createdAt?: number; label?: string } };
    const createdAt =
      typeof imported.meta?.createdAt === 'number'
        ? imported.meta.createdAt
        : typeof (data as { checkpointDate?: number }).checkpointDate === 'number'
          ? (data as { checkpointDate: number }).checkpointDate
          : Date.now();

    const meta: FullCheckpointMeta = {
      id: `cp_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
      formatVersion: FULL_CHECKPOINT_FORMAT_VERSION,
      createdAt,
      label: label?.trim() || imported.meta?.label?.trim() || this.defaultLabel('import'),
      source: 'import',
      sizeBytes: this.estimateSize(payload),
      stats,
    };

    await checkpointStore.put({ ...meta, payload });
    await this.pruneOld();
    return meta;
  }

  // ==================== 内部工具 ====================

  private async snapshotCurrent(): Promise<FullCheckpointPayload> {
    const idb = await indexedDBStorage.get(null);
    const localStorageData: Record<string, string> = {};
    if (typeof localStorage !== 'undefined') {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key == null) continue;
        const value = localStorage.getItem(key);
        if (value != null) localStorageData[key] = value;
      }
    }
    return { idb, localStorage: localStorageData };
  }

  /** 从负载统计各类数据量 */
  computeStats(payload: FullCheckpointPayload): FullCheckpointStats {
    const bookmarks = (this.asArray(payload.idb?.bookmarks)) as Bookmark[];
    const tags = this.asArray(payload.idb?.tags);
    const categories = this.asArray(payload.idb?.categories);
    const graveyard = this.asArray(payload.idb?.graveyard);
    const screenshotCount = bookmarks.filter(
      (b) => typeof b?.imagePreviewUrl === 'string' && b.imagePreviewUrl.length > 0
    ).length;

    return {
      bookmarkCount: bookmarks.length,
      screenshotCount,
      tagCount: tags.length,
      categoryCount: categories.length,
      graveyardCount: graveyard.length,
      idbKeyCount: payload.idb ? Object.keys(payload.idb).length : 0,
      localStorageKeyCount: payload.localStorage ? Object.keys(payload.localStorage).length : 0,
    };
  }

  /**
   * 将任意受支持格式的检查点/导出文件归一化为全量负载。
   * - v2 全量格式：{ format, payload }
   * - v1 旧检查点 / 纯导出：顶层 bookmarks/tags/... 键
   */
  normalizeToPayload(data: unknown): { payload: FullCheckpointPayload; stats: FullCheckpointStats } {
    if (data == null || typeof data !== 'object') {
      throw new Error('文件内容不是有效的检查点');
    }

    const full = data as Partial<FullCheckpointFile>;
    if (full.format === 'tigermark-full-checkpoint' && full.payload) {
      return { payload: full.payload, stats: this.computeStats(full.payload) };
    }

    const legacy = data as {
      bookmarks?: unknown[];
      tags?: unknown[];
      categories?: unknown[];
      settings?: unknown;
      graveyard?: unknown[];
      linkCheckProgress?: unknown;
      categoryMigrationDone?: unknown;
      aiArchiveCheckpoint?: unknown;
      uiState?: unknown;
    };

    if (!Array.isArray(legacy.bookmarks) && !Array.isArray(legacy.tags) && !Array.isArray(legacy.categories)) {
      throw new Error('文件中没有可识别的书签/标签/分类数据');
    }

    const localStorageData: Record<string, string> = {};
    try {
      if (legacy.aiArchiveCheckpoint) {
        localStorageData['ai_archive_checkpoint'] = JSON.stringify(legacy.aiArchiveCheckpoint);
      }
      if (legacy.uiState) {
        localStorageData['tigermark-store'] = JSON.stringify(legacy.uiState);
      }
    } catch { /* 序列化失败则跳过 */ }

    const payload: FullCheckpointPayload = {
      idb: {
        ...(Array.isArray(legacy.bookmarks) ? { bookmarks: legacy.bookmarks } : {}),
        ...(Array.isArray(legacy.tags) ? { tags: legacy.tags } : {}),
        ...(Array.isArray(legacy.categories) ? { categories: legacy.categories } : {}),
        ...(legacy.settings !== undefined ? { settings: legacy.settings } : {}),
        ...(Array.isArray(legacy.graveyard) ? { graveyard: legacy.graveyard } : {}),
        ...(legacy.linkCheckProgress != null ? { linkCheckProgress: legacy.linkCheckProgress } : {}),
        ...(legacy.categoryMigrationDone != null ? { categoryMigrationDone: legacy.categoryMigrationDone } : {}),
      },
      localStorage: localStorageData,
    };

    return { payload, stats: this.computeStats(payload) };
  }

  /** 创建全量检查点并返回可下载的文件结构（v2 全量格式，同时存入扩展内检查点历史） */
  async createCheckpointFile(): Promise<FullCheckpointFile> {
    const meta = await this.create(undefined, 'manual');
    const record = await this.get(meta.id);

    const file: FullCheckpointFile = {
      format: 'tigermark-full-checkpoint',
      formatVersion: FULL_CHECKPOINT_FORMAT_VERSION,
      meta,
      payload: record?.payload ?? { idb: {}, localStorage: {} },
    };
    return file;
  }

  /** 从 v2 全量文件 / v1 旧检查点 / 纯导出格式恢复 */
  async restoreCheckpointFile(data: unknown): Promise<void> {
    const { payload } = this.normalizeToPayload(data);
    await this.applyPayload(payload);
  }

  private asArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
  }

  private estimateSize(payload: FullCheckpointPayload): number {
    try {
      return new Blob([JSON.stringify(payload)]).size;
    } catch {
      return JSON.stringify(payload).length;
    }
  }

  private defaultLabel(source: FullCheckpointMeta['source']): string {
    const time = new Date().toLocaleString();
    if (source === 'auto') return `恢复前自动备份 ${time}`;
    if (source === 'import') return `从文件导入 ${time}`;
    return `手动备份 ${time}`;
  }

  /** 超出上限时淘汰最旧的检查点 */
  private async pruneOld(): Promise<void> {
    const metas = await checkpointStore.listMeta();
    if (metas.length <= MAX_CHECKPOINTS) return;
    const outdated = metas.slice(MAX_CHECKPOINTS);
    for (const meta of outdated) {
      await checkpointStore.delete(meta.id);
    }
  }
}

export type { FullCheckpointMeta, FullCheckpointPayload, FullCheckpointStats, FullCheckpointFile };

export const checkpointService = new CheckpointService();
