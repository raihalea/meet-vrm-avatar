// 設定の型・デフォルト・storage ラッパ
export interface Settings {
  enabled: boolean;
  avatarId: string;
  smoothing: number;
}

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  avatarId: 'default',
  smoothing: 0.4,
};

const STORAGE_KEY = 'mva_settings_v1';

export async function loadSettings(): Promise<Settings> {
  try {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const stored = data[STORAGE_KEY];
    if (stored && typeof stored === 'object') {
      return { ...DEFAULT_SETTINGS, ...stored };
    }
  } catch (e) {
    console.warn('[MVA] loadSettings failed, using defaults', e);
  }
  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(settings: Settings): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: settings });
}

export function onSettingsChanged(handler: (s: Settings) => void): () => void {
  const listener = (
    changes: { [key: string]: chrome.storage.StorageChange },
    area: chrome.storage.AreaName,
  ) => {
    if (area !== 'local') return;
    const change = changes[STORAGE_KEY];
    if (!change) return;
    const next = change.newValue;
    if (next && typeof next === 'object') {
      handler({ ...DEFAULT_SETTINGS, ...next });
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
