/* Оформление: палитры, фон, скругления, размер текста.
   Подключается в <head> до отрисовки, чтобы не было вспышки другого цвета. */
(() => {
  'use strict';

  // Спокойные палитры: оттенок и насыщенность. Всё остальное считается от них.
  const PRESETS = {
    indigo:   { h: 250, s: 42, name: 'Индиго' },
    ocean:    { h: 205, s: 44, name: 'Океан' },
    emerald:  { h: 160, s: 36, name: 'Изумруд' },
    graphite: { h: 215, s: 10, name: 'Графит' },
    plum:     { h: 295, s: 34, name: 'Слива' },
    amber:    { h: 30,  s: 46, name: 'Янтарь' },
  };

  const DEFAULTS = {
    preset: 'indigo', hue: 250, sat: 42, bg: 'aurora', glass: 55,
    radius: 'medium', font: 100, motion: true, density: 'normal', kiosk: true,
  };

  const KEY = 'dmf-theme';
  const hsl = (h, s, l, a) => `hsl(${((Math.round(h) % 360) + 360) % 360} ${Math.round(s)}% ${l}%${a != null ? ` / ${a}` : ''})`;

  function base(a) {
    if (a.preset !== 'custom' && PRESETS[a.preset]) return PRESETS[a.preset];
    return { h: a.hue, s: a.sat };
  }

  function palette(h, s) {
    return {
      '--accent': hsl(h, s + 8, 72),
      '--accent2': hsl(h + 30, s + 4, 68),
      '--grad': `linear-gradient(120deg, ${hsl(h, s + 6, 52)}, ${hsl(h + 30, s + 4, 48)})`,
      '--accent-glow': hsl(h, s + 6, 48, 0.32),
      '--focus': hsl(h, s + 10, 74),
      '--bg0': hsl(h, s * 0.7, 7),
      '--bg1': hsl(h + 18, s * 0.6, 12),
      '--bg2': hsl(h - 22, s * 0.6, 9),
      '--bg3': hsl(h + 40, s * 0.55, 11),
      '--bg4': hsl(h - 8, s * 0.65, 10),
      '--blob1': hsl(h, s + 8, 44),
      '--blob2': hsl(h + 40, s + 2, 40),
      '--blob3': hsl(h - 50, s, 38),
      // спокойные цвета состояний, не зависят от палитры
      '--ok': 'hsl(158 46% 56%)',
      '--err': 'hsl(350 62% 66%)',
      '--warn': 'hsl(40 72% 64%)',
    };
  }

  const RADII = { small: 10, medium: 16, large: 24 };
  const DENS = { compact: 0.82, normal: 1, roomy: 1.2 };

  function clean(a) {
    const o = { ...DEFAULTS, ...(a || {}) };
    if (!PRESETS[o.preset] && o.preset !== 'custom') o.preset = DEFAULTS.preset;
    return o;
  }

  // full=false: только цвета и фон (для киоска)
  function apply(appearance, full = true) {
    const a = clean(appearance);
    const root = document.documentElement;
    const b = base(a);
    const p = palette(b.h, b.s);
    for (const k in p) root.style.setProperty(k, p[k]);
    root.dataset.bg = a.bg;
    root.dataset.motion = a.motion ? 'on' : 'off';
    if (full) {
      root.style.setProperty('--glass-a', (0.03 + (a.glass / 100) * 0.13).toFixed(3));
      root.style.setProperty('--blur', `${Math.round(6 + (a.glass / 100) * 26)}px`);
      root.style.setProperty('--r', `${RADII[a.radius] || 16}px`);
      root.style.setProperty('--d', String(DENS[a.density] || 1));
      root.style.setProperty('--fs', String((a.font || 100) / 100));
      root.dataset.density = a.density;
    }
    if (full) { try { localStorage.setItem(KEY, JSON.stringify(a)); } catch { /* приватный режим */ } }
    return a;
  }

  // Киоск берёт цвета панели, если это не отключено в настройках
  function applyKiosk(prefs) {
    const a = prefs && prefs.appearance;
    const root = document.documentElement;
    if (a && a.kiosk) return apply(a, false);
    for (const k of Object.keys(palette(250, 40))) root.style.removeProperty(k);
    delete root.dataset.bg;
    return null;
  }

  function cached() {
    try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; }
  }

  window.Theme = { PRESETS, DEFAULTS, RADII, apply, applyKiosk, clean, palette, base, cached };

  // страница панели: сразу применяем сохранённое
  if (document.documentElement.hasAttribute('data-theme-auto')) apply(cached() || DEFAULTS);
})();
