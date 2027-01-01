/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        canvas: {
          DEFAULT: '#F8F9FB',
          subtle: '#F1F4F8',
        },
        ink: {
          DEFAULT: '#0B1220',
          secondary: '#475569',
          muted: '#64748B',
        },
        brand: {
          50: '#EEF2FF',
          100: '#E0E7FF',
          500: '#3B82F6',
          600: '#2563EB',
          700: '#1D4ED8',
        },
      },
      fontFamily: {
        sans: [
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei"',
          '"Segoe UI"',
          'Inter',
          'system-ui',
          '-apple-system',
          'sans-serif',
        ],
        mono: [
          '"JetBrains Mono"',
          '"Cascadia Code"',
          '"Fira Code"',
          'Consolas',
          'ui-monospace',
          'SFMono-Regular',
          'monospace',
        ],
      },
      boxShadow: {
        soft: '0 1px 2px rgba(15, 23, 42, 0.04), 0 4px 12px -4px rgba(15, 23, 42, 0.06)',
        panel: '0 1px 2px rgba(15, 23, 42, 0.04), 0 12px 32px -12px rgba(15, 23, 42, 0.09)',
        'panel-hover': '0 4px 10px rgba(15, 23, 42, 0.05), 0 20px 44px -16px rgba(15, 23, 42, 0.16)',
        modal: '0 24px 64px -16px rgba(15, 23, 42, 0.24), 0 2px 8px rgba(15, 23, 42, 0.06)',
        'blue-glow': '0 0 0 1px rgba(37, 99, 235, 0.24), 0 10px 26px -10px rgba(37, 99, 235, 0.32)',
      },
    },
  },
  plugins: [],
};
