import type { DesignConfig } from './api';
import { applyLang, type Lang } from './i18n';

const THEME_KEY = 'nsc_theme';
const LANG_KEY = 'nsc_lang';

const FONT_STACKS: Record<string, string> = {
  'system-ui': 'system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif',
  Tahoma: 'Tahoma, "Segoe UI", system-ui, sans-serif',
  'Segoe UI': '"Segoe UI", system-ui, Tahoma, sans-serif',
  Georgia: 'Georgia, "Times New Roman", serif',
};

/** Apply design tokens (colors, radius, font, sidebar, motion, login bg) to the live DOM. */
export function applyDesignCss(d: DesignConfig): void {
  const root = document.documentElement;
  root.style.setProperty('--primary', d.primaryColor);
  root.style.setProperty('--primary-hover', `color-mix(in srgb, ${d.primaryColor}, #000 18%)`);
  root.style.setProperty('--accent', d.secondaryColor);
  root.style.setProperty('--radius', `${d.borderRadius}px`);
  root.style.setProperty('--radius-lg', `${d.borderRadius + 8}px`);
  root.style.setProperty('--radius-sm', `${Math.max(6, Math.round(d.borderRadius * 0.7))}px`);
  root.style.setProperty('--font', FONT_STACKS[d.fontFamily] ?? FONT_STACKS['system-ui']);
  if (d.loginBackground) root.style.setProperty('--login-bg', d.loginBackground);
  else root.style.removeProperty('--login-bg');

  document.body.classList.toggle('motion-off', d.animation === 'reduced');
  document.body.classList.remove('sidebar-primary', 'sidebar-dark', 'sidebar-light');
  document.body.classList.add(`sidebar-${d.sidebarStyle}`);

  // Defaults apply only until the user makes an explicit choice.
  if (!localStorage.getItem(THEME_KEY)) {
    const theme =
      d.themeDefault === 'system'
        ? window.matchMedia('(prefers-color-scheme: dark)').matches
          ? 'dark'
          : 'light'
        : d.themeDefault;
    localStorage.setItem(THEME_KEY, theme);
    root.dataset.theme = theme;
  }
  if (!localStorage.getItem(LANG_KEY)) {
    applyLang(d.defaultLanguage as Lang);
  }
}

/** Logo source: tenant business logo → app logo → default asset. */
export function resolveLogo(design: { businessLogo?: string | null; appLogo?: string | null } | null): string {
  return design?.businessLogo || design?.appLogo || '/logo-app.png';
}
