import { AIService } from '../../services/ai';
import { settingsStorage } from '../../core/storage/settings';
import type { Settings } from '../../types/index';

const aiService = AIService.getInstance();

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

    updateSettings: async (updates: any) => {
      try {
        await settingsStorage.updateSettings(updates);

        const state = get();
        const newSettings = { ...state.settings, ...updates };
        set({ settings: newSettings });

        if (updates.aiApiKey || updates.contentSafetyLevel) {
          await aiService.initialize(newSettings);
        }
      } catch (error) {
        set({ error: error instanceof Error ? error.message : '更新设置失败' });
      }
    },
  };
}
