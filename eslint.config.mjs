import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["web/public/sw.js"],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
  },
  {
    files: ["web/**/*.{ts,tsx}"],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ["web/src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: "dangerouslySetInnerHTML is forbidden in web/src; use SafeMarkdown or JSX.",
        },
        {
          selector: "Identifier[name='dangerouslySetInnerHTML']",
          message: "dangerouslySetInnerHTML is forbidden in web/src; use SafeMarkdown or JSX.",
        },
        {
          selector: "MemberExpression[property.value='dangerouslySetInnerHTML']",
          message: "dangerouslySetInnerHTML is forbidden in web/src; use SafeMarkdown or JSX.",
        },
        {
          selector: "Identifier[name='innerHTML']",
          message: "innerHTML is forbidden in web/src; use React rendering instead.",
        },
        {
          selector: "MemberExpression[property.value='innerHTML']",
          message: "innerHTML is forbidden in web/src; use React rendering instead.",
        },
      ],
    },
  },
  {
    files: ["server/**/*.ts", "shared/**/*.ts", "scripts/**/*.{js,mjs}", "*.config.{js,mjs,ts}"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  eslintConfigPrettier,
);
