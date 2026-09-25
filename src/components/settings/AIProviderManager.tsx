/**
 * AI 供应商管理 — 多供应商列表（新增/编辑/删除/切换），修改即时保存生效。
 * 数据源 = store.settings.aiProviders；写入经 updateSettings → 存储层归一化。
 */
import React, { useState } from 'react';
import { Plus, Pencil, Trash2, Send, Check, X, Server } from 'lucide-react';
import { useBookmarkStore } from '../../store/index';
import { t } from '../../i18n';
import { aiBridge, createProviderId } from '../../core/ai';
import type { AIProviderConfig } from '../../types/index';

type TestResult = { ok: boolean; text: string };

const inputClass =
  'w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-md bg-white dark:bg-gray-700 text-gray-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-primary';

function formatTestResultText(r: {
  ok: boolean;
  messageKey: string;
  detail?: string;
  model?: string;
  latencyMs?: number;
}): string {
  return r.ok
    ? t('settingsTestOk', [r.model || '', r.detail || '', String(r.latencyMs ?? 0)])
    : `${t(r.messageKey, r.detail ? [r.detail] : undefined)}${r.latencyMs ? ` (${r.latencyMs}ms)` : ''}`;
}

const AIProviderManager: React.FC = () => {
  const { settings, updateSettings } = useBookmarkStore();
  const providers = settings.aiProviders ?? [];
  const activeId = settings.aiActiveProviderId ?? providers[0]?.id;

  const [draft, setDraft] = useState<AIProviderConfig | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});

  const persistProviders = async (
    next: AIProviderConfig[],
    nextActiveId?: string
  ) => {
    await updateSettings({
      aiProviders: next,
      ...(nextActiveId ? { aiActiveProviderId: nextActiveId } : {}),
    });
  };

  const startCreate = () => {
    setDraft({ id: createProviderId(), name: '', baseUrl: '', apiKey: '', model: '' });
    setTestResults({});
  };

  const startEdit = (p: AIProviderConfig) => {
    setDraft({ ...p });
    setTestResults({});
  };

  const cancelEdit = () => setDraft(null);

  const handleSaveDraft = async () => {
    if (!draft || isSaving) return;
    if (!draft.baseUrl.trim()) {
      alert(t('settingsProviderBaseUrlRequired'));
      return;
    }
    if (!draft.model.trim()) {
      alert(t('settingsProviderModelRequired'));
      return;
    }

    setIsSaving(true);
    try {
      const saved: AIProviderConfig = {
        ...draft,
        name: draft.name.trim() || draft.model.trim(),
        baseUrl: draft.baseUrl.trim().replace(/\/+$/, ''),
        model: draft.model.trim(),
      };
      const exists = providers.some(p => p.id === saved.id);
      const next = exists
        ? providers.map(p => (p.id === saved.id ? saved : p))
        : [...providers, saved];
      // 新增首个供应商 / 或激活目标被移除时，归一化会兜底回落，这里显式指向
      const nextActiveId = activeId && next.some(p => p.id === activeId) ? activeId : saved.id;
      await persistProviders(next, nextActiveId);
      setDraft(null);
    } finally {
      setIsSaving(false);
    }
  };

  const handleSetActive = async (id: string) => {
    if (id === activeId) return;
    await persistProviders(providers, id);
  };

  const handleDelete = async (p: AIProviderConfig) => {
    if (providers.length <= 1) {
      alert(t('settingsProviderLastOne'));
      return;
    }
    if (!confirm(t('settingsProviderDeleteConfirm', p.name))) return;
    await persistProviders(providers.filter(x => x.id !== p.id));
  };

  const handleTest = async (target: AIProviderConfig) => {
    setTestingId(target.id);
    try {
      const r = await aiBridge.testProvider(target);
      setTestResults(prev => ({ ...prev, [target.id]: { ok: r.ok, text: formatTestResultText(r) } }));
    } catch (error) {
      setTestResults(prev => ({
        ...prev,
        [target.id]: { ok: false, text: t('settingsTestNetworkError', (error as Error).message) },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const renderDraftForm = (d: AIProviderConfig) => (
    <div className="rounded-lg border border-primary/40 bg-primary/5 p-4 space-y-4">
      <div className="flex items-center justify-between">
        <h4 className="text-sm font-semibold text-gray-900 dark:text-white flex items-center gap-2">
          <Server className="w-4 h-4 text-primary" />
          {providers.some(p => p.id === d.id) ? t('settingsProviderEdit') : t('settingsProviderAdd')}
        </h4>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
            {t('settingsProviderName')}
          </label>
          <input
            type="text"
            value={d.name}
            onChange={(e) => setDraft({ ...d, name: e.target.value })}
            placeholder={t('settingsProviderNamePlaceholder')}
            className={inputClass}
          />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
            {t('settingsModelName')}
          </label>
          <input
            type="text"
            value={d.model}
            onChange={(e) => setDraft({ ...d, model: e.target.value })}
            placeholder={t('settingsModelNamePlaceholder')}
            className={inputClass}
          />
        </div>
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
          {t('settingsApiBaseUrl')}
        </label>
        <input
          type="text"
          value={d.baseUrl}
          onChange={(e) => setDraft({ ...d, baseUrl: e.target.value })}
          placeholder="https://api.deepseek.com 或 http://127.0.0.1:1234"
          className={inputClass}
        />
        <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">{t('settingsApiBaseUrlHint')}</p>
      </div>

      <div>
        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
          {t('settingsAiApiKey')}
        </label>
        <input
          type="password"
          value={d.apiKey}
          onChange={(e) => setDraft({ ...d, apiKey: e.target.value })}
          placeholder={t('settingsAiApiKeyPlaceholder')}
          className={inputClass}
        />
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
            {t('settingsAiMaxContextTokens')}
          </label>
          <input
            type="number"
            min={512}
            step={512}
            value={d.maxContextTokens ?? ''}
            onChange={(e) => {
              const v = e.target.value.trim();
              setDraft({ ...d, maxContextTokens: v === '' ? undefined : Number(v) });
            }}
            placeholder={t('settingsAiMaxContextTokensPlaceholder')}
            className={inputClass}
          />
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">{t('settingsAiMaxContextTokensHint')}</p>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
            {t('settingsAiMaxConcurrent')}
          </label>
          <input
            type="number"
            min={1}
            max={16}
            step={1}
            value={d.maxConcurrent ?? ''}
            onChange={(e) => {
              const v = e.target.value.trim();
              setDraft({ ...d, maxConcurrent: v === '' ? undefined : Number(v) });
            }}
            placeholder={t('settingsAiMaxConcurrentPlaceholder')}
            className={inputClass}
          />
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">{t('settingsAiMaxConcurrentHint')}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={handleSaveDraft}
          disabled={isSaving}
          className="inline-flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white text-sm font-medium rounded-md transition-colors"
        >
          <Check className="w-4 h-4" />
          {t('settingsProviderSave')}
        </button>
        <button
          onClick={cancelEdit}
          className="inline-flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 text-sm font-medium rounded-md hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
        >
          <X className="w-4 h-4" />
          {t('settingsProviderCancel')}
        </button>
        <button
          onClick={() => handleTest(d)}
          disabled={testingId === d.id}
          className="inline-flex items-center gap-2 px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-md text-sm font-medium text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-700 hover:bg-gray-50 dark:hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Send className="w-4 h-4" />
          {testingId === d.id ? t('settingsTestConnectionTesting') : t('settingsTestConnection')}
        </button>
      </div>
      {testResults[d.id] && (
        <p className={`text-sm break-all ${testResults[d.id].ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}`}>
          {testResults[d.id].text}
        </p>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h3 className="text-sm font-medium text-gray-900 dark:text-white">
            {t('settingsAiProvidersTitle')}
          </h3>
          <p className="text-sm text-gray-600 dark:text-gray-400">
            {t('settingsAiProvidersHint')}
          </p>
        </div>
        <button
          onClick={startCreate}
          disabled={!!draft}
          className="shrink-0 inline-flex items-center gap-2 px-3 py-2 bg-primary hover:bg-primary-hover disabled:opacity-50 text-white text-sm font-medium rounded-md transition-colors"
        >
          <Plus className="w-4 h-4" />
          {t('settingsProviderAdd')}
        </button>
      </div>

      {draft && !providers.some(p => p.id === draft.id) && renderDraftForm(draft)}

      <div className="space-y-2">
        {providers.map((p) => {
          const isActive = p.id === activeId;
          const isEditing = draft?.id === p.id;

          if (isEditing && draft) return <React.Fragment key={p.id}>{renderDraftForm(draft)}</React.Fragment>;

          return (
            <div
              key={p.id}
              className={`flex flex-wrap items-center gap-3 rounded-lg border p-3 ${
                isActive
                  ? 'border-primary/50 bg-primary/5'
                  : 'border-gray-200 dark:border-gray-700'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-medium text-gray-900 dark:text-white truncate">
                    {p.name}
                  </span>
                  {isActive && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-primary/10 text-primary">
                      <Check className="w-3 h-3" />
                      {t('settingsProviderActive')}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 truncate">
                  {p.model} · {p.baseUrl}
                  {p.apiKey ? '' : ` · ${t('settingsProviderNotSet')}`}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {!isActive && (
                  <button
                    onClick={() => handleSetActive(p.id)}
                    disabled={isSaving}
                    className="px-3 py-1.5 text-xs font-medium rounded-md border border-primary/40 text-primary hover:bg-primary/10 disabled:opacity-50 transition-colors"
                  >
                    {t('settingsProviderSetActive')}
                  </button>
                )}
                <button
                  onClick={() => startEdit(p)}
                  className="p-1.5 text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
                  title={t('settingsProviderEdit')}
                >
                  <Pencil className="w-4 h-4" />
                </button>
                <button
                  onClick={() => handleDelete(p)}
                  disabled={providers.length <= 1}
                  className="p-1.5 text-gray-500 hover:text-red-600 dark:hover:text-red-400 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                  title={t('settingsProviderDelete')}
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default AIProviderManager;
