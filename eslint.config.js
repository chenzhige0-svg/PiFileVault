import eslintCommentsConfigs from "@eslint-community/eslint-plugin-eslint-comments/configs";
import tseslint from "typescript-eslint";

import pifv from "./tools/eslint-plugin-pifv/index.mjs";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "deploy/web-dist/**",
      "**/node_modules/**",
      "**/*.d.ts",
      "workers/**",
      "data/**",
      "scripts/**",
      "openapi/**",
    ],
  },
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  eslintCommentsConfigs.recommended,
  {
    plugins: {
      pifv,
    },
    rules: {
      "@eslint-community/eslint-comments/no-use": ["error", { allow: [] }],
      "pifv/no-empty-catch": "error",
    },
  },
  ...tseslint.configs.recommendedTypeChecked.map((config) => ({
    ...config,
    files: ["**/*.ts"],
  })),
  {
    files: ["**/*.ts"],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["vitest.config.ts", ".pi/extensions/*.ts"],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": "error",
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "no-console": "off",
      "prefer-const": "error",
      eqeqeq: ["error", "smart"],
      "pifv/layer-boundaries": "error",
      "pifv/no-raw-fs-mutation": "error",
      "pifv/no-hardcoded-secrets-or-user-paths": "error",
      "pifv/no-double-cast": "error",
      "pifv/no-console-in-lib": "error",
      "pifv/kebab-case-filename": "error",
      "pifv/require-schema-describe": "error",
    },
  },
);
