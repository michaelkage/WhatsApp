/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: { extend: {
    fontFamily: { sans: ["DM Sans", "sans-serif"], mono: ["DM Mono", "monospace"] },
    colors: { ink: "#090d0b", panel: "#111815", line: "#26322c", mint: "#b7f7d1", signal: "#42d68a" },
    boxShadow: { glow: "0 0 35px rgba(66,214,138,.12)" }
  }},
  plugins: []
};