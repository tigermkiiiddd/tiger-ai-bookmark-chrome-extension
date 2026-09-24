import { aiBridge } from '../../core/ai';
import { settingsStorage } from '../../core/storage/settings';
import type { Settings } from '../../types/index';

export const settingsInitialState = {
  settings: {
    theme: 'system',
    aiAutoTagging: true,
    contentSafetyLevel: 'BLOCK_NONE',
    syncDirection: 'bidirectional'
  } as Settings,
};

export function createSettingsSlice(
  set: (partial: any) => void,
  get: () => any
) {
  return {
    loadSettings: async () => {
      try {
        const settings = await settingsStorage.getSettings();
        set({ settings });
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '加载设置失败' });
      }
    },

    updateSettings: async (updates: Partial<Settings>) => {
      try {
        // 以存储层归一化结果为准（供应商列表合成/旧字段迁移）
        const newSettings = await settingsStorage.updateSettings(updates);
        set({ settings: newSettings });

        // 桥接层按配置差异决定是否重建引擎：供应商切换/编辑由此即时生效
        await aiBridge.ensureReady(newSettings);
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '更新设置失败' });
      }
    },
  };
}
