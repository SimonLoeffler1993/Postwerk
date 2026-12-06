import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import de from './de';
import en from './en';

const stored = localStorage.getItem('pw.lang');
const browser = navigator.language?.toLowerCase().startsWith('de') ? 'de' : 'en';

void i18n.use(initReactI18next).init({
  resources: { de: { translation: de }, en: { translation: en } },
  lng: stored === 'de' || stored === 'en' ? stored : browser,
  fallbackLng: 'de',
  interpolation: { escapeValue: false },
  returnNull: false,
});

export function setLanguage(lang: 'de' | 'en') {
  localStorage.setItem('pw.lang', lang);
  void i18n.changeLanguage(lang);
  document.documentElement.lang = lang;
}

export default i18n;
