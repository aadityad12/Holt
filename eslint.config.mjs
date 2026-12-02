import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import globals from "globals";
import tseslint from "typescript-eslint";

const BANNED_DOM_SINKS = [
  "dangerouslySetInnerHTML",
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "createContextualFragment",
  "setHTMLUnsafe",
];

function sinkSelectorRules() {
  const rules = [];
  for (const sink of BANNED_DOM_SINKS) {
    const message = `${sink} is forbidden in web/src; use SafeMarkdown or React JSX rendering.`;
    rules.push(
      { selector: `JSXAttribute[name.name='${sink}']`, message },
      { selector: `Identifier[name='${sink}']`, message },
      { selector: `Property[key.value='${sink}']`, message },
      { selector: `Literal[value='${sink}']`, message },
      { selector: `TemplateElement[value.cooked='${sink}']`, message },
      { selector: `TemplateElement[value.raw='${sink}']`, message },
    );
  }
  const docWriteMsg =
    "document.write is forbidden in web/src; use SafeMarkdown or React JSX rendering.";
  rules.push(
    {
      selector: "MemberExpression[object.name='document'][property.name='write']",
      message: docWriteMsg,
    },
    {
      selector: "MemberExpression[object.name='document'][property.value='write']",
      message: docWriteMsg,
    },
    {
      selector:
        "MemberExpression[object.name='document'][property.type='TemplateLiteral'][property.quasis.length=1][property.quasis.0.value.cooked='write']",
      message: docWriteMsg,
    },
    {
      selector:
        "MemberExpression[object.name='document'][property.type='TemplateLiteral'][property.quasis.length=1][property.quasis.0.value.raw='write']",
      message: docWriteMsg,
    },
    {
      selector: "MemberExpression[object.property.name='document'][property.name='write']",
      message: docWriteMsg,
    },
    {
      selector: "MemberExpression[object.property.name='document'][property.value='write']",
      message: docWriteMsg,
    },
    { selector: "Property[key.value='document.write']", message: docWriteMsg },
    { selector: "Literal[value='document.write']", message: docWriteMsg },
    { selector: "TemplateElement[value.cooked='document.write']", message: docWriteMsg },
    { selector: "TemplateElement[value.raw='document.write']", message: docWriteMsg },
  );
  return rules;
}

export default tseslint.config(
  {
    ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["web/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    files: ["web/public/sw.js"],
    languageOptions: {
      globals: {
        ...globals.serviceworker,
      },
    },
  },
  {
    files: ["web/src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    rules: {
      "no-restricted-syntax": ["error", ...sinkSelectorRules()],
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
