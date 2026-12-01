import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Transient CommonJS build output for the T2 roster-repair script
    // (compiled via scripts/tsconfig.repair.json, never committed).
    "scripts/.build/**",
    // Gitignored local data dumps / one-off scratch scripts (may hold PII; never committed).
    "scripts/.local-dumps/**",
  ]),
]);

export default eslintConfig;
