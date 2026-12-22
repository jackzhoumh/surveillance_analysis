import {RATES} from '../../config/defaults.ts';
import type {DecodeMode} from '../contracts/types';

export type Locale = 'zh-CN' | 'en-US';
export type StepMode = 'unscaled' | 'scaled' | 'fixed';
export type ThemeMode = 'day' | 'night' | 'system';

export interface Preferences {
  delay: number;
  rate: number;
  mode: DecodeMode;
  theme: ThemeMode;
  lang: Locale;
  stepMode: StepMode;
  jumpStep: number;
}

export const defaults: Preferences = {
  delay: 1,
  rate: 1,
  mode: 'auto',
  theme: 'system',
  lang: 'zh-CN',
  stepMode: 'unscaled',
  jumpStep: 1,
};

export function preferences(s: any = {}): Preferences {
  return {
    delay: Number.isFinite(s?.delay) && s.delay >= 0 ? s.delay : 1,
    rate: RATES.includes(s?.rate) ? s.rate : 1,
    mode: s?.mode === 'software' ? 'software' : 'auto',
    theme: ['day', 'night', 'system'].includes(s?.theme)
      ? s.theme
      : typeof s?.light === 'boolean'
        ? s.light
          ? 'day'
          : 'night'
        : 'system',
    lang: s?.lang === 'en-US' ? 'en-US' : 'zh-CN',
    stepMode: ['unscaled', 'scaled', 'fixed'].includes(s?.stepMode) ? s.stepMode : 'unscaled',
    jumpStep:
      Number.isFinite(s?.jumpStep) && s.jumpStep >= 0.1 && s.jumpStep <= 3600 ? s.jumpStep : 1,
  };
}
