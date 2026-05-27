// background service worker
// - 設定は chrome.storage.local 中心で管理 (content script から直接読み書き)
// - 必要に応じてタブへ broadcast する (ON/OFF 即時通知用)
import { loadSettings, type Settings } from '../shared/settings.js';

console.debug('[MVA/bg] service worker booted');

chrome.runtime.onInstalled.addListener(async () => {
  const current = await loadSettings();
  console.debug('[MVA/bg] installed; current settings:', current);
});

// popup → service worker への問い合わせ (現在の設定取得など)
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return false;
  if (msg.type === 'GET_SETTINGS') {
    void loadSettings().then((s) => sendResponse(s));
    return true; // async response
  }
  return false;
});

// 設定変更時、Meet タブの content script に通知 (M5 即時切替の足がかり)
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  if (!changes['mva_settings_v1']) return;
  const settings = changes['mva_settings_v1'].newValue as Settings | undefined;
  if (!settings) return;
  const tabs = await chrome.tabs.query({ url: 'https://meet.google.com/*' });
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_BROADCAST', settings });
    } catch {
      // タブが listener を持たない場合は無視 (chrome.storage.onChanged で拾える)
    }
  }
});
