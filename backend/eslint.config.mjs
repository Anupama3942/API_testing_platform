import js from "@eslint/js";
import globals from "globals";

/**
 * Backend ESLint flat configuration.
 *
 * NOTE: TypeScript source linting via `typescript-eslint` is currently blocked
 * because upstream `typescript-eslint@8.77.x` declares peer dependency
 * `typescript >=4.8.4 <6.1.0`, while `backend` uses `typescript@7.1.2`.
 * TypeScript strict-mode checks run via `npm run typecheck` (`tsc --noEmit`).
 * Track full TS ESLint enablement in docs/TECHNICAL_DEBT.md once upstream
 * adds TypeScript 7 support (or after an approved dependency decision).
 */
export default [
  {
    ignores: ["dist/**", "node_modules/**", "src/**", "tests/**", "prisma/**"],
  },
  js.configs.recommended,
  {
    files: ["**/*.{js,mjs,cjs}"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      eqeqeq: ["error", "always"],
      "no-eval": "error",
      "no-implied-eval": "error",
    },
  },
];
