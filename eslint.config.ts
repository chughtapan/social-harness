/**
 * @file The repository's one ESLint flat configuration: the strict preset on
 * every TypeScript file, then the presets for barrels and integration tests.
 */
import comments from "@eslint-community/eslint-plugin-eslint-comments";
import { plugin as guard } from "eslint-plugin-agent-code-guard";

type GuardPreset = typeof guard.configs.documentation;

/** Build outputs, dependencies and agent state are not linted. */
const globalIgnores = {
  ignores: ["**/dist/**", "**/node_modules/**", "**/*.d.ts", ".claude/**"],
};

/** ESLint and Vitest load a configuration module through its default export. */
const configModuleRules = {
  files: ["**/*.config.ts"],
  rules: { "import-x/no-default-export": "off" },
};

/** Per-file line ceiling, counting neither blanks nor comments. */
const DEFAULT_MAX_LINES = 1050;

/** Signatures describe parameters and returns; prose adds caller obligations. */
const documentationRules = {
  "jsdoc/require-param": "off",
  "jsdoc/require-returns": "off",
  // A category is the Reference section that shows the declaration.
  "jsdoc/informative-docs": ["error", { excludedTags: ["category"] }],
};

/** One TypeScript project covers every linted file. */
const languageOptions = {
  ...guard.configs.strict.languageOptions,
  parserOptions: {
    project: ["./tsconfig.check.json"],
    tsconfigRootDir: import.meta.dirname,
  },
};

/** Rules for `// eslint-disable` comments in every TypeScript file. */
const disableCommentRules = {
  files: ["**/*.ts"],
  languageOptions,
  plugins: { "eslint-comments": comments },
  rules: {
    "eslint-comments/require-description": ["error", { ignore: [] }],
  },
};

function makeStrictRules() {
  return {
    ...guard.configs.strict.rules,
    "max-lines-per-function": [
      "error",
      { max: 120, skipBlankLines: true, skipComments: true, IIFEs: true },
    ],
    "sonarjs/max-lines-per-function": "off",
    "max-statements": "off",
    complexity: ["error", { max: 16 }],
    "sonarjs/cyclomatic-complexity": "off",
    "sonarjs/cognitive-complexity": ["error", 20],
    "max-nested-callbacks": ["error", 5],
    "agent-code-guard/no-vacuous-jsdoc": "error",
    ...documentationRules,
    "agent-code-guard/prefer-stepdown-function-order": "error",
    "agent-code-guard/require-stable-file-shell": "error",
    // The architecture analyzer owns deterministic file, folder, domain, and
    // workspace-package cycle detection in one cached whole-project pass.
    "import-x/no-cycle": "off",
    // The TypeScript-aware rule reports the same deprecated-symbol uses without
    // repeating Sonar's expensive type walk for every file.
    "sonarjs/deprecation": "off",
    "@typescript-eslint/naming-convention": [
      "error",
      {
        selector: ["classProperty", "objectLiteralProperty", "typeProperty"],
        modifiers: ["requiresQuotes"],
        format: null,
      },
      // An Effect schema is a constant that shares its PascalCase name with the type it decodes.
      {
        selector: "variable",
        modifiers: ["const", "global"],
        format: ["camelCase", "PascalCase", "UPPER_CASE"],
        leadingUnderscore: "forbid",
        trailingUnderscore: "forbid",
      },
      ...presetEntryOptions("@typescript-eslint/naming-convention"),
    ],
    // TypeScript reports a real redeclaration; this rule also reports a schema and the type that shares its name.
    "@typescript-eslint/no-redeclare": "off",
    "@typescript-eslint/no-invalid-void-type": [
      "error",
      {
        allowAsThisParameter: false,
        allowInGenericTypeArguments: [
          "Deferred.Deferred",
          "Effect.Effect",
          "Either.Either",
          "Exit.Exit",
          "Fiber.RuntimeFiber",
        ],
      },
    ],
    "max-lines": [
      "error",
      { max: DEFAULT_MAX_LINES, skipBlankLines: true, skipComments: true },
    ],
    // Disabled: knip runs once at the workspace root (whole-monorepo)
    // via `pnpm lint`; per-package lint scripts run eslint only.
    "agent-code-guard/require-knip-in-lint": "off",
    // Effect and Option constructors intentionally return distinct closed variants
    // through one declared union. SonarJS treats those variants as inconsistent
    // return types even when TypeScript proves the public return type.
    "sonarjs/function-return-type": "off",
    // TypeScript's control-flow analysis owns these checks. SonarJS loses the
    // established narrowing for Effect Schema unions and generic array methods,
    // so it reports errors for statically typed object and string operands.
    "sonarjs/in-operator-type-error": "off",
    "sonarjs/argument-type": "off",
    // `sharnessd` takes `--help` or nothing, which needs no argument parser.
    "agent-code-guard/prefer-effect-platform": ["error", { disable: ["argv"] }],
  };
}

/**
 * The options a strict preset rule entry carries after its severity, so a
 * workspace override can extend the preset instead of replacing it.
 */
function presetEntryOptions(rule: string): readonly unknown[] {
  const entry = guard.configs.strict.rules[rule];
  return Array.isArray(entry) ? entry.slice(1) : [];
}

function makePresetBlock(files: readonly string[], preset: GuardPreset) {
  return {
    files: [...files],
    languageOptions,
    plugins: preset.plugins,
    rules: preset.rules,
  };
}

/** A spec asserts the literal reasons, codes and names that are the contract under test. */
const specAssertionRules = {
  files: ["**/*.spec.ts"],
  rules: { "agent-code-guard/no-hardcoded-assertion-literals": "off" },
};

/** The specs that start `sharnessd` processes. */
const INTEGRATION_SPECS = ["tests/integration/**/*.spec.ts"];

export default [
  globalIgnores,
  {
    files: ["**/*.ts"],
    languageOptions,
    plugins: guard.configs.strict.plugins,
    settings: guard.configs.strict.settings,
    rules: makeStrictRules(),
  },
  disableCommentRules,
  {
    ...makePresetBlock(["src/**/index.ts"], guard.configs.documentation),
    rules: { ...guard.configs.documentation.rules, ...documentationRules },
  },
  makePresetBlock(INTEGRATION_SPECS, guard.configs.integrationTests),
  {
    files: INTEGRATION_SPECS,
    rules: { "agent-code-guard/no-example-only-tests": "off" },
  },
  configModuleRules,
  specAssertionRules,
];
