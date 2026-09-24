/**
 * 备份文件夹服务 - File System Access API（方案 B）
 *
 * 用户在扩展页面选择一个本机文件夹（任意盘符/路径均可），
 * 之后每次全量备份自动把 JSON 文件写入该文件夹。
 *
 * - 句柄（FileSystemDirectoryHandle 支持结构化克隆）存放在检查点库
 *   TIGERMARKIII_CHECKPOINTS / kv 中，主库清空不影响。
 * - 浏览器重启后句柄权限可能回落为 prompt（Chrome 安全策略），
 *   此时 writeBackup 返回 NEED_PERMISSION，需用户在页面点一次「重新授权」。
 * - 仅 Chrome/Edge 桌面版支持；Firefox 会抛 UNSUPPORTED。
 */

import { checkpointStore } from '../core/storage/checkpointStore';

const FOLDER_HANDLE_KEY = 'backupFolderHandle';

export interface FsDirectoryHandle {
  readonly name?: string;
  queryPermission(desc?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission(desc?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  getFileHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<{
    createWritable(options?: { keepExistingData?: boolean }): Promise<{
      write(data: string | Blob | BufferSource): Promise<void>;
      close(): Promise<void>;
    }>;
  }>;
}

/** writeBackup 结果：文件名=成功；null=未设置文件夹；NEED_PERMISSION=需重新授权 */
export type BackupWriteResult = string | 'NEED_PERMISSION' | null;

type PickerWindow = Window & {
  showDirectoryPicker?: (options?: {
    id?: string;
    mode?: 'read' | 'readwrite';
    startIn?: string;
  }) => Promise<FsDirectoryHandle>;
};

class BackupFolderService {
  private cached: FsDirectoryHandle | null | undefined;

  /** 已保存的文件夹句柄（null = 未设置） */
  async getHandle(): Promise<FsDirectoryHandle | null> {
    if (this.cached !== undefined) return this.cached;
    try {
      const stored = await checkpointStore.kvGet<FsDirectoryHandle>(FOLDER_HANDLE_KEY);
      this.cached = stored ?? null;
    } catch {
      this.cached = null;
    }
    return this.cached;
  }

  /** 弹出系统目录选择器（需用户手势），保存句柄并返回文件夹名 */
  async pickFolder(): Promise<string> {
    const picker = (window as PickerWindow).showDirectoryPicker;
    if (!picker) throw new Error('UNSUPPORTED');

    const handle = await picker.call(window, {
      id: 'tigermark-backup',
      mode: 'readwrite',
      startIn: 'documents',
    });
    await checkpointStore.kvSet(FOLDER_HANDLE_KEY, handle);
    this.cached = handle;
    return handle.name || 'backup-folder';
  }

  async clearFolder(): Promise<void> {
    try {
      await checkpointStore.kvDelete(FOLDER_HANDLE_KEY);
    } catch { /* 忽略 */ }
    this.cached = null;
  }

  /** 当前句柄的写权限状态（未设置时返回 'denied'） */
  async getPermissionState(): Promise<PermissionState> {
    const handle = await this.getHandle();
    if (!handle) return 'denied';
    try {
      return await handle.queryPermission({ mode: 'readwrite' });
    } catch {
      return 'prompt';
    }
  }

  /** 需在用户手势（按钮点击）中调用：为已保存的文件夹请求写权限 */
  async reauthorize(): Promise<PermissionState> {
    const handle = await this.getHandle();
    if (!handle) return 'denied';
    try {
      return await handle.requestPermission({ mode: 'readwrite' });
    } catch {
      return 'prompt';
    }
  }

  /**
   * 把备份内容写入已设置的文件夹。
   * 不弹任何对话框；权限不足时返回 NEED_PERMISSION（不自动弹授权，避免无手势报错）。
   */
  async writeBackup(filename: string, content: string): Promise<BackupWriteResult> {
    const handle = await this.getHandle();
    if (!handle) return null;

    let state: PermissionState;
    try {
      state = await handle.queryPermission({ mode: 'readwrite' });
    } catch {
      state = 'prompt';
    }
    if (state !== 'granted') return 'NEED_PERMISSION';

    const fileHandle = await handle.getFileHandle(filename, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(content);
    await writable.close();
    return filename;
  }
}

export const backupFolderService = new BackupFolderService();
