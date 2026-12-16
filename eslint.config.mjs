import js from "@eslint/js";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

const production = [
  "apps/desktop/src/**/*.{ts,tsx}",
  "packages/ui/src/**/*.{ts,tsx}",
];

export default [
  { ignores: ["**/*.test.*", "**/*.stories.*", "**/test-setup.ts"] },
  {
    files: production,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: "./apps/desktop/tsconfig.json",
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.browser,
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      "jsx-a11y": jsxA11y,
      "react-hooks": reactHooks,
    },
    rules: {
      "no-debugger": js.configs.recommended.rules["no-debugger"],
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/no-for-in-array": "error",
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
      "jsx-a11y/alt-text": "error",
      "jsx-a11y/aria-props": "error",
      "jsx-a11y/aria-proptypes": "error",
      "jsx-a11y/role-has-required-aria-props": "error",
    },
  },
];
