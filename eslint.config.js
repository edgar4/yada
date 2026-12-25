import js from "@eslint/js";
import ts from "typescript-eslint";
export default ts.config(
  {
    ignores: [
      "dist/**",
      "coverage/**",
      "work/**",
      "yada-branding/**",
      "scripts/bun.d.ts",
    ],
  },
  js.configs.recommended,
  ...ts.configs.strictTypeChecked,
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unsafe-class-instance-assignment": "off",
    },
  },
  { files: ["**/*.{js,mjs}"], extends: [ts.configs.disableTypeChecked] },
  {
    files: ["site/assets/widget-demo.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        location: "readonly",
        globalThis: "readonly",
        Response: "readonly",
        URL: "readonly",
        ReadableStream: "readonly",
        TextEncoder: "readonly",
        setTimeout: "readonly",
      },
    },
  },
  {
    files: ["examples/starter/public/client.js"],
    languageOptions: {
      globals: Object.fromEntries(
        [
          "Yada",
          "MutationObserver",
          "cancelAnimationFrame",
          "crypto",
          "document",
          "fetch",
          "localStorage",
          "location",
          "matchMedia",
          "performance",
          "requestAnimationFrame",
          "structuredClone",
          "window",
        ].map((name) => [name, "readonly"]),
      ),
    },
  },
  {
    files: ["scripts/*.mjs", "deploy/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        Buffer: "readonly",
        AbortSignal: "readonly",
        Bun: "readonly",
      },
    },
  },
  {
    files: ["src/core/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            "**/providers/**",
            "**/integrations/**",
            "**/connectors/**",
            "**/storage/**",
            "node:*",
          ],
        },
      ],
    },
  },
  {
    files: [
      "src/core/**/*.ts",
      "src/providers/**/*.ts",
      "src/storage/**/*.ts",
      "src/service/**/*.ts",
      "src/connectors/**/*.ts",
      "src/coding/**/*.ts",
      "src/cli/**/*.{ts,tsx}",
      "src/skills/**/*.ts",
      "src/evals/**/*.ts",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        "window",
        "document",
        "navigator",
        "localStorage",
        "sessionStorage",
        "HTMLElement",
        "customElements",
      ],
    },
  },
);
