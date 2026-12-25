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

const DOC_WRITE_MSG =
  "document.write and document.writeln are forbidden in web/src; use SafeMarkdown or React JSX rendering.";

function unwrapTs(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ChainExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function staticStringValue(node, constStrings) {
  const cur = unwrapTs(node);
  if (!cur) return null;
  if (cur.type === "Literal" && typeof cur.value === "string") return cur.value;
  if (cur.type === "TemplateLiteral" && cur.expressions.length === 0) {
    return cur.quasis[0]?.value.cooked ?? cur.quasis[0]?.value.raw ?? null;
  }
  if (cur.type === "Identifier" && constStrings.has(cur.name)) {
    return constStrings.get(cur.name);
  }
  return null;
}

function isDocumentExpr(node, docAliases) {
  const cur = unwrapTs(node);
  if (!cur) return false;
  if (cur.type === "Identifier") {
    return cur.name === "document" || docAliases.has(cur.name);
  }
  if (cur.type === "MemberExpression" && !cur.computed && cur.property.type === "Identifier") {
    const obj = unwrapTs(cur.object);
    if (
      cur.property.name === "document" &&
      obj?.type === "Identifier" &&
      (obj.name === "window" || obj.name === "globalThis" || obj.name === "self")
    ) {
      return true;
    }
    if (
      cur.property.name === "prototype" &&
      obj?.type === "Identifier" &&
      (obj.name === "Document" || obj.name === "HTMLDocument")
    ) {
      return true;
    }
  }
  return false;
}

const holtSecurityPlugin = {
  rules: {
    "no-document-write": {
      meta: { type: "problem", schema: [] },
      create(context) {
        const docAliases = new Set();
        const constStrings = new Map();
        const isWriteName = (name) => name === "write" || name === "writeln";
        return {
          VariableDeclarator(node) {
            if (!node.init) return;
            if (node.id.type === "Identifier") {
              if (isDocumentExpr(node.init, docAliases)) {
                docAliases.add(node.id.name);
              }
              const str = staticStringValue(node.init, constStrings);
              if (str !== null) {
                constStrings.set(node.id.name, str);
              }
            } else if (node.id.type === "ObjectPattern" && isDocumentExpr(node.init, docAliases)) {
              for (const prop of node.id.properties) {
                if (prop.type !== "Property") continue;
                const keyName = prop.computed
                  ? staticStringValue(prop.key, constStrings)
                  : prop.key.type === "Identifier"
                    ? prop.key.name
                    : prop.key.type === "Literal" && typeof prop.key.value === "string"
                      ? prop.key.value
                      : null;
                if (keyName !== null && isWriteName(keyName)) {
                  context.report({ node: prop, message: DOC_WRITE_MSG });
                }
              }
            }
          },
          MemberExpression(node) {
            if (!isDocumentExpr(node.object, docAliases)) return;
            const propName = node.computed
              ? staticStringValue(node.property, constStrings)
              : node.property.type === "Identifier"
                ? node.property.name
                : null;
            if (propName !== null && isWriteName(propName)) {
              context.report({ node, message: DOC_WRITE_MSG });
            }
          },
        };
      },
    },
  },
};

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
  return rules;
}

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "**/test-results/**",
      "**/playwright-report/**",
    ],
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
    plugins: {
      holt: holtSecurityPlugin,
    },
    rules: {
      "no-restricted-syntax": ["error", ...sinkSelectorRules()],
      "holt/no-document-write": "error",
    },
  },
  {
    files: [
      "agent-runner/**/*.mjs",
      "arena/**/*.mjs",
      "web/e2e/**/*.mjs",
      "web/playwright.config.ts",
      "server/**/*.ts",
      "shared/**/*.ts",
      "bench/**/*.ts",
      "demo/**/*.ts",
      "scripts/**/*.{js,mjs}",
      "*.config.{js,mjs,ts}",
    ],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  eslintConfigPrettier,
);
