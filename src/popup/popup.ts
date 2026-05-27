// popup UI: ON/OFF, アバター選択, スムージング
import { loadSettings, saveSettings, type Settings } from '../shared/settings.js';

const $enabled = document.getElementById('enabled') as HTMLInputElement;
const $avatar = document.getElementById('avatar') as HTMLSelectElement;
const $smoothing = document.getElementById('smoothing') as HTMLInputElement;
const $smoothingValue = document.getElementById('smoothing-value') as HTMLSpanElement;

let current: Settings;

function applyToUi(s: Settings): void {
  $enabled.checked = s.enabled;
  $avatar.value = s.avatarId;
  $smoothing.value = String(s.smoothing);
  $smoothingValue.textContent = s.smoothing.toFixed(2);
}

async function persist(): Promise<void> {
  await saveSettings(current);
}

async function init(): Promise<void> {
  current = await loadSettings();
  applyToUi(current);

  $enabled.addEventListener('change', async () => {
    current = { ...current, enabled: $enabled.checked };
    await persist();
  });

  $avatar.addEventListener('change', async () => {
    current = { ...current, avatarId: $avatar.value };
    await persist();
  });

  $smoothing.addEventListener('input', () => {
    const v = parseFloat($smoothing.value);
    $smoothingValue.textContent = v.toFixed(2);
  });

  $smoothing.addEventListener('change', async () => {
    const v = parseFloat($smoothing.value);
    current = { ...current, smoothing: v };
    await persist();
  });
}

void init();
