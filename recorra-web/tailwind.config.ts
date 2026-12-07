import type { Config } from 'tailwindcss';

// Visual "vidro + azul NX" (canvas fotográfico, cartões translúcidos, cápsulas).
// Todas as cores semânticas vêm de variáveis CSS (globals.css) para o tema claro/escuro.
const config: Config = {
  content: ['./src/**/*.{ts,tsx}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        primary: {
          DEFAULT: 'var(--primary)', // azul NX (mais claro no escuro para leitura)
          hover: 'var(--accent-hover)',
          soft: 'var(--lime)',
          tint: 'var(--primary-tint)',
        },
        accent: { DEFAULT: 'var(--accent)', on: 'var(--on-accent)' },
        success: { DEFAULT: 'var(--good)', tint: 'var(--success-tint)' },
        warning: { DEFAULT: '#F0A93B', tint: 'var(--warning-tint)' },
        warn: 'var(--warn-text)',
        danger: { DEFAULT: 'var(--bad)', tint: 'var(--danger-tint)' },
        ink: 'var(--ink)',
        muted: 'var(--muted)',
        line: 'var(--line)',
        surface: 'var(--surface)',
        canvas: 'var(--canvas)',
        glass: 'var(--glass)',
        pill: { DEFAULT: 'var(--pill)', on: 'var(--on-pill)' },
      },
      borderRadius: {
        DEFAULT: '12px',
        lg: '22px',
        xl: '26px',
      },
      fontFamily: {
        sans: ['Urbanist', 'ui-sans-serif', 'system-ui', 'Segoe UI', 'sans-serif'],
        display: ['Urbanist', 'ui-sans-serif', 'system-ui', 'sans-serif'],
      },
      transitionTimingFunction: {
        glass: 'cubic-bezier(.2,.8,.2,1)',
      },
    },
  },
  plugins: [],
};

export default config;
