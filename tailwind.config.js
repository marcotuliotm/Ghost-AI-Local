/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
    // Reply HTML is built in Rust with these classes
    "./src-tauri/src/markdown.rs",
  ],
  theme: {
    extend: {
      colors: {
        // Semantic tokens backed by CSS variables (see globals.css). These adapt
        // to the macOS light/dark appearance automatically via prefers-color-scheme.
        ghost: {
          accent: 'rgb(var(--accent) / <alpha-value>)',
          'accent-hover': 'rgb(var(--accent) / 0.85)',
          text: 'rgb(var(--label) / <alpha-value>)',
          'text-muted': 'rgb(var(--label-secondary) / <alpha-value>)',
          // Hints and footnotes: use this instead of text-muted + opacity-*,
          // which drops the text below WCAG AA contrast (see textContrast.test.ts)
          'text-tertiary': 'rgb(var(--label-tertiary) / <alpha-value>)',
          border: 'rgb(var(--separator) / 0.12)',
          'border-hover': 'rgb(var(--separator) / 0.22)',
          // Control fills (replace the old hardcoded white/x utilities)
          fill: 'rgb(var(--surface) / 0.06)',
          'fill-strong': 'rgb(var(--surface) / 0.12)',
          surface: 'rgb(var(--surface) / 0.10)',
          // Status messages as text: readable in light and dark (see textContrast.test.ts)
          'error-text': 'rgb(var(--error-text) / <alpha-value>)',
          'warning-text': 'rgb(var(--warning-text) / <alpha-value>)',
          'success-text': 'rgb(var(--success-text) / <alpha-value>)',
          // Apple system status colors: dots, fills and rings, never text
          success: '#34C759',
          warning: '#FF9F0A',
          error: '#FF453B',
        },
      },
      // macOS text styles at the default 13px body (rem = Settings > Font size,
      // set on <html>), so the font-size setting scales the whole UI
      fontSize: {
        footnote: ['0.77rem', { lineHeight: '1.3' }],   // 10pt
        subhead: ['0.846rem', { lineHeight: '1.35' }],  // 11pt
        callout: ['0.923rem', { lineHeight: '1.4' }],   // 12pt
        body: ['1rem', { lineHeight: '1.4' }],          // 13pt
        title3: ['1.154rem', { lineHeight: '1.3' }],    // 15pt
      },
      animation: {
        'fade-in': 'fadeIn 0.2s ease-out',
        'slide-up': 'slideUp 0.3s ease-out',
        'pulse-dot': 'pulseDot 1.5s ease-in-out infinite',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        pulseDot: {
          '0%, 100%': { opacity: '1' },
          '50%': { opacity: '0.3' },
        },
      },
    },
  },
  plugins: [],
}
