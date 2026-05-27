// popup UI: ON/OFF, アバター選択, スムージング, 背景色/画像
import { loadSettings, saveSettings, type Settings } from '../shared/settings.js';

const $enabled = document.getElementById('enabled') as HTMLInputElement;
const $avatar = document.getElementById('avatar') as HTMLSelectElement;
const $smoothing = document.getElementById('smoothing') as HTMLInputElement;
const $smoothingValue = document.getElementById('smoothing-value') as HTMLSpanElement;
const $bgColor = document.getElementById('bg-color') as HTMLInputElement;
const $bgImageFile = document.getElementById('bg-image-file') as HTMLInputElement;
const $bgImageControls = document.getElementById('bg-image-controls') as HTMLDivElement;
const $bgImageClear = document.getElementById('bg-image-clear') as HTMLButtonElement;

let current: Settings;

function applyToUi(s: Settings): void {
  $enabled.checked = s.enabled;
  $avatar.value = s.avatarId;
  $smoothing.value = String(s.smoothing);
  $smoothingValue.textContent = s.smoothing.toFixed(2);
  $bgColor.value = s.backgroundColor;
  $bgImageControls.style.display = s.backgroundImage ? 'flex' : 'none';
}

async function persist(): Promise<void> {
  await saveSettings(current);
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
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

  $bgColor.addEventListener('change', async () => {
    current = { ...current, backgroundColor: $bgColor.value };
    await persist();
  });

  $bgImageFile.addEventListener('change', async () => {
    const file = $bgImageFile.files?.[0];
    if (!file) return;
    try {
      const dataUrl = await readFileAsDataURL(file);
      current = { ...current, backgroundImage: dataUrl };
      await persist();
      applyToUi(current);
    } catch (e) {
      console.error('[MVA/popup] background image read failed', e);
    }
  });

  $bgImageClear.addEventListener('click', async () => {
    current = { ...current, backgroundImage: null };
    await persist();
    $bgImageFile.value = '';
    applyToUi(current);
  });
}

void init();
