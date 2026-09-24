import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowLeft,
  Database,
  Download,
  RotateCcw,
  Trash2,
  Upload,
} from 'lucide-react';
import { checkpointService, MAX_CHECKPOINTS } from '../services/checkpointService';
import { backupFolderService } from '../services/backupFolderService';
import type { FullCheckpointMeta } from '../services/checkpointTypes';
import { t } from '../i18n';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString();
}

function fileTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** 带秒的时间戳，用于备份文件夹内文件名，避免同分钟覆盖 */
function fileTimestampFull(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * 展示用：扩展内快照（IndexedDB）在本机的典型存放路径。
 * 浏览器不向扩展暴露真实的 profile 目录，只能给出可推算的部分：
 * 用户数据根目录 + profile 名需用户自行对照，扩展 ID 可确定。
 */
function getStoragePathDisplay(): string {
  const id =
    typeof chrome !== 'undefined' && chrome.runtime?.id ? chrome.runtime.id : '<extension-id>';
  const isEdge = typeof navigator !== 'undefined' && /Edg\//.test(navigator.userAgent);
  const root = isEdge
    ? '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data'
    : '%LOCALAPPDATA%\\Google\\Chrome\\User Data';
  return `${root}\\<Profile>\\IndexedDB\\chrome-extension_${id}_0.indexeddb.leveldb`;
}

function downloadJson(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const sourceBadgeClass: Record<FullCheckpointMeta['source'], string> = {
  manual: 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300',
  auto: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300',
  import: 'bg-purple-100 text-purple-700 dark:bg-purple-900/50 dark:text-purple-300',
};

const CheckpointManagerPage: React.FC = () => {
  const [checkpoints, setCheckpoints] = useState<FullCheckpointMeta[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isCreating, setIsCreating] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [folderName, setFolderName] = useState<string | null>(null);
  const [folderPerm, setFolderPerm] = useState<PermissionState>('denied');

  const refresh = useCallback(async () => {
    try {
      const list = await checkpointService.list();
      setCheckpoints(list);
    } catch (error) {
      console.error('[Checkpoint] 加载备份列表失败:', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  const refreshFolder = useCallback(async () => {
    const handle = await backupFolderService.getHandle();
    setFolderName(handle?.name ?? null);
    setFolderPerm(await backupFolderService.getPermissionState());
  }, []);

  useEffect(() => {
    void refresh();
    void refreshFolder();
  }, [refresh, refreshFolder]);

  const flash = (ok: boolean, text: string) => {
    setNotice({ ok, text });
    setTimeout(() => setNotice(null), 6000);
  };

  const handleCreate = async () => {
    setIsCreating(true);
    try {
      const meta = await checkpointService.create(undefined, 'manual');
      await refresh();

      // 若设置了备份文件夹，自动写入一份 JSON 副本
      let writeNote = '';
      try {
        const json = await checkpointService.exportToFileJson(meta.id);
        const filename = `tigermark-checkpoint-${fileTimestampFull(meta.createdAt)}.json`;
        const result = await backupFolderService.writeBackup(filename, json);
        if (result === filename) {
          writeNote = ` ${t('ckptFolderWritten', filename)}`;
        } else if (result === 'NEED_PERMISSION') {
          writeNote = ` ${t('ckptFolderWritePermNeeded')}`;
        }
      } catch (error) {
        console.error('[Checkpoint] 写入备份文件夹失败:', error);
        writeNote = ` ${t('ckptFolderWriteFailed')}`;
      }

      flash(true, t('ckptCreateSuccess') + writeNote);
    } catch (error) {
      console.error('[Checkpoint] 创建备份失败:', error);
      flash(false, t('ckptCreateFailed'));
    } finally {
      setIsCreating(false);
    }
  };

  const handlePickFolder = async () => {
    try {
      const name = await backupFolderService.pickFolder();
      await refreshFolder();
      flash(true, t('ckptFolderPicked', name));
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      console.error('[Checkpoint] 选择备份文件夹失败:', error);
      const unsupported = error instanceof Error && error.message === 'UNSUPPORTED';
      flash(false, unsupported ? t('ckptFolderPickUnsupported') : t('ckptFolderPickFailed'));
    }
  };

  const handleReauthorizeFolder = async () => {
    const state = await backupFolderService.reauthorize();
    await refreshFolder();
    flash(state === 'granted', state === 'granted' ? t('ckptFolderOk') : t('ckptFolderNeedPerm'));
  };

  const handleClearFolder = async () => {
    await backupFolderService.clearFolder();
    await refreshFolder();
    flash(true, t('ckptFolderCleared'));
  };

  const handleImportFile = async (file: File) => {
    setIsImporting(true);
    try {
      const text = await file.text();
      await checkpointService.importFromText(text);
      await refresh();
      flash(true, t('ckptImportSuccess'));
    } catch (error) {
      console.error('[Checkpoint] 导入备份失败:', error);
      flash(false, `${t('ckptImportFailed')}${error instanceof Error ? `: ${error.message}` : ''}`);
    } finally {
      setIsImporting(false);
    }
  };

  const handleRestore = async (cp: FullCheckpointMeta) => {
    const confirmed = confirm(t('ckptRestoreConfirm', formatTime(cp.createdAt)));
    if (!confirmed) return;

    setRestoringId(cp.id);
    try {
      const preRestore = await checkpointService.restore(cp.id);
      flash(
        true,
        preRestore
          ? `${t('ckptRestoreSuccess')} ${t('ckptPreRestoreNote', preRestore.label)}`
          : t('ckptRestoreSuccess')
      );
      // 数据已被整体替换，刷新后从新数据加载
      setTimeout(() => window.location.reload(), 1200);
    } catch (error) {
      console.error('[Checkpoint] 恢复失败:', error);
      setRestoringId(null);
      flash(false, t('ckptRestoreFailed'));
    }
  };

  const handleExport = async (cp: FullCheckpointMeta) => {
    try {
      const json = await checkpointService.exportToFileJson(cp.id);
      downloadJson(`tigermark-checkpoint-${fileTimestamp(cp.createdAt)}.json`, json);
    } catch (error) {
      console.error('[Checkpoint] 导出备份失败:', error);
      flash(false, t('ckptExportFailed'));
    }
  };

  const handleDelete = async (cp: FullCheckpointMeta) => {
    if (!confirm(t('ckptDeleteConfirm', cp.label))) return;
    try {
      await checkpointService.delete(cp.id);
      await refresh();
    } catch (error) {
      console.error('[Checkpoint] 删除备份失败:', error);
      flash(false, t('ckptDeleteFailed'));
    }
  };

  const renderStats = (cp: FullCheckpointMeta) => {
    const items: string[] = [
      `${t('ckptStatBookmarks')} ${cp.stats.bookmarkCount}`,
      `${t('ckptStatScreenshots')} ${cp.stats.screenshotCount}`,
      `${t('ckptStatTags')} ${cp.stats.tagCount}`,
      `${t('ckptStatCategories')} ${cp.stats.categoryCount}`,
    ];
    if (cp.stats.graveyardCount > 0) {
      items.push(`${t('ckptStatGraveyard')} ${cp.stats.graveyardCount}`);
    }
    return items.join(' · ');
  };

  return (
    <div className="max-w-4xl mx-auto">
      <div className="px-6 pt-6 pb-16">
        <div className="mb-8">
          <Link
            to="/settings"
            className="inline-flex items-center gap-2 text-gray-600 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white mb-4"
          >
            <ArrowLeft className="w-4 h-4" />
            {t('ckptBackToSettings')}
          </Link>
          <h1 className="text-3xl font-bold text-gray-900 dark:text-white flex items-center gap-3">
            <Database className="w-7 h-7 text-primary" />
            {t('ckptPageTitle')}
          </h1>
          <p className="mt-2 text-gray-600 dark:text-gray-400">
            {t('ckptPageDescription', String(MAX_CHECKPOINTS))}
          </p>
        </div>

        {/* 操作区 */}
        <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-5 mb-6">
          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={handleCreate}
              disabled={isCreating || isImporting}
              className="flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-md transition-colors"
            >
              <Database className="w-4 h-4" />
              {isCreating ? t('ckptCreating') : t('ckptCreateNow')}
            </button>

            <label
              className={`flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 transition-colors ${
                isCreating || isImporting ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
              }`}
            >
              <Upload className="w-4 h-4" />
              {isImporting ? t('ckptImporting') : t('ckptImportBtn')}
              <input
                type="file"
                accept=".json,application/json"
                className="hidden"
                disabled={isCreating || isImporting}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleImportFile(file);
                  e.target.value = '';
                }}
              />
            </label>

            <span className="text-xs text-gray-500 dark:text-gray-400 ml-auto">
              {t('ckptKeepHint', String(MAX_CHECKPOINTS))}
            </span>
          </div>

          {notice && (
            <p className={`mt-3 text-sm break-all ${notice.ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
              {notice.text}
            </p>
          )}

          <div className="mt-4 pt-3 border-t border-gray-100 dark:border-gray-700">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-gray-600 dark:text-gray-300">
                {t('ckptFolderTitle')}
              </span>
              {folderName ? (
                <>
                  <span
                    className="text-xs text-gray-600 dark:text-gray-300 truncate max-w-[16rem]"
                    title={folderName}
                  >
                    📁 {folderName}
                  </span>
                  <span
                    className={`px-2 py-0.5 rounded text-xs ${
                      folderPerm === 'granted'
                        ? 'bg-green-100 text-green-700 dark:bg-green-900/50 dark:text-green-300'
                        : 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300'
                    }`}
                  >
                    {folderPerm === 'granted' ? t('ckptFolderOk') : t('ckptFolderNeedPerm')}
                  </span>
                  {folderPerm !== 'granted' && (
                    <button
                      onClick={() => void handleReauthorizeFolder()}
                      className="px-2.5 py-1 text-xs bg-amber-600 hover:bg-amber-700 text-white rounded-md transition-colors"
                    >
                      {t('ckptFolderReauth')}
                    </button>
                  )}
                  <button
                    onClick={() => void handlePickFolder()}
                    className="px-2.5 py-1 text-xs border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-600 rounded-md transition-colors"
                  >
                    {t('ckptFolderChange')}
                  </button>
                  <button
                    onClick={() => void handleClearFolder()}
                    className="px-2.5 py-1 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded-md transition-colors"
                  >
                    {t('ckptFolderRemove')}
                  </button>
                </>
              ) : (
                <button
                  onClick={() => void handlePickFolder()}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 rounded-md transition-colors"
                >
                  📁 {t('ckptFolderPick')}
                </button>
              )}
            </div>
            <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
              {t('ckptFolderDesc')}
            </p>
          </div>

          <div className="mt-4 pt-3 border-t border-gray-100 dark:border-gray-700">
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('ckptStoragePathLabel')}</p>
            <code className="mt-1 block text-xs text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-gray-900 rounded px-2 py-1.5 break-all select-all">
              {getStoragePathDisplay()}
            </code>
            <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">
              {t('ckptStoragePathNote')}
            </p>
          </div>
        </div>

        {/* 备份记录列表 */}
        <section className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-5">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">
            {t('ckptListTitle')}
            {!isLoading && (
              <span className="ml-2 text-sm font-normal text-gray-500 dark:text-gray-400">
                ({checkpoints.length})
              </span>
            )}
          </h2>

          {isLoading ? (
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('ckptLoading')}</p>
          ) : checkpoints.length === 0 ? (
            <div className="py-10 text-center">
              <Database className="w-10 h-10 mx-auto text-gray-300 dark:text-gray-600 mb-3" />
              <p className="text-sm text-gray-500 dark:text-gray-400">{t('ckptListEmpty')}</p>
            </div>
          ) : (
            <ul className="space-y-3">
              {checkpoints.map((cp) => (
                <li
                  key={cp.id}
                  className="border border-gray-200 dark:border-gray-700 rounded-lg p-4 hover:border-gray-300 dark:hover:border-gray-600 transition-colors"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-gray-900 dark:text-white truncate max-w-full">
                          {cp.label}
                        </span>
                        <span className={`px-2 py-0.5 rounded text-xs ${sourceBadgeClass[cp.source]}`}>
                          {t(`ckptSource${cp.source === 'manual' ? 'Manual' : cp.source === 'auto' ? 'Auto' : 'Import'}`)}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                        {formatTime(cp.createdAt)} · {formatBytes(cp.sizeBytes)}
                      </p>
                      <p className="mt-1.5 text-sm text-gray-600 dark:text-gray-300 break-all">
                        {renderStats(cp)}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        onClick={() => void handleRestore(cp)}
                        disabled={restoringId !== null}
                        title={t('ckptRestore')}
                        className="flex items-center gap-1.5 px-3 py-1.5 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white text-sm rounded-md transition-colors"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        {restoringId === cp.id ? t('ckptRestoring') : t('ckptRestore')}
                      </button>
                      <button
                        onClick={() => void handleExport(cp)}
                        disabled={restoringId !== null}
                        title={t('ckptExport')}
                        className="flex items-center gap-1.5 px-3 py-1.5 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50 text-sm rounded-md transition-colors"
                      >
                        <Download className="w-3.5 h-3.5" />
                        {t('ckptExport')}
                      </button>
                      <button
                        onClick={() => void handleDelete(cp)}
                        disabled={restoringId !== null}
                        title={t('ckptDelete')}
                        className="flex items-center justify-center p-1.5 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50 rounded-md transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};

export default CheckpointManagerPage;
