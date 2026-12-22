import zhEntries from '../../docs/help/zh-CN.json';
import enEntries from '../../docs/help/en-US.json';
import type {Locale} from '../../components/settings/preferences';

export type Topic = keyof typeof zhEntries;
export type HelpCatalog = {[K in Topic]: [string, string]};

export const HELP = zhEntries as HelpCatalog;
export const HELP_BY_LOCALE: Record<Locale, HelpCatalog> = {
  'zh-CN': zhEntries as HelpCatalog,
  'en-US': enEntries as HelpCatalog,
};

export function helpFor(locale: Locale = 'zh-CN'): HelpCatalog {
  return HELP_BY_LOCALE[locale] ?? HELP;
}
