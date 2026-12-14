/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      screens: {
        // side-by-side layout; phones (either way up) stack the stage over the panels
        wide: { raw: "(min-width: 768px) and (min-height: 520px)" },
        touch: { raw: "(pointer: coarse)" },
      },
      fontFamily: {
        sans: ["Inter", "Noto Sans JP", "system-ui", "sans-serif"],
      },
    },
  },
  plugins: [],
};
