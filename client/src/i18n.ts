import en from './locales/en.json';
import fa from './locales/fa.json';
import ps from './locales/ps.json';

export type Lang = 'en' | 'fa' | 'ps';

export const LANGS: { code: Lang; label: string; dir: 'ltr' | 'rtl'; locale: string }[] = [
  { code: 'en', label: 'English', dir: 'ltr', locale: 'en-US' },
  { code: 'fa', label: 'دری / فارسی', dir: 'rtl', locale: 'fa-IR' },
  { code: 'ps', label: 'پښتو', dir: 'rtl', locale: 'ps-AF' },
];

const resources: Record<Lang, Record<string, string>> = { en, fa, ps };
const STORAGE_KEY = 'nsc_lang';

export function getInitialLang(): Lang {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (saved === 'fa' || saved === 'ps' || saved === 'en') return saved;
  return 'en';
}

export function applyLang(lang: Lang): void {
  const meta = LANGS.find((l) => l.code === lang)!;
  document.documentElement.lang = lang;
  document.documentElement.dir = meta.dir;
  localStorage.setItem(STORAGE_KEY, lang);
}

export function makeT(lang: Lang) {
  const dict = resources[lang];
  const fallback = resources.en;
  return (key: string): string => dict[key] ?? fallback[key] ?? key;
}

export function formatNumber(lang: Lang, value: number): string {
  const meta = LANGS.find((l) => l.code === lang)!;
  return new Intl.NumberFormat(meta.locale).format(value);
}

export function formatDate(lang: Lang, iso: string): string {
  const meta = LANGS.find((l) => l.code === lang)!;
  const d = new Date(iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(meta.locale, { dateStyle: 'medium' }).format(d);
}
