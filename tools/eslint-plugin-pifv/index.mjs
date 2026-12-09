import kebabCaseFilename from "./rules/kebab-case-filename.mjs";
import layerBoundaries from "./rules/layer-boundaries.mjs";
import noConsoleInLib from "./rules/no-console-in-lib.mjs";
import noDoubleCast from "./rules/no-double-cast.mjs";
import noEmptyCatch from "./rules/no-empty-catch.mjs";
import noHardcodedSecretsOrUserPaths from "./rules/no-hardcoded-secrets-or-user-paths.mjs";
import noRawFsMutation from "./rules/no-raw-fs-mutation.mjs";
import requireSchemaDescribe from "./rules/require-schema-describe.mjs";

const plugin = {
  meta: {
    name: "eslint-plugin-pifv",
    version: "0.1.0",
  },
  rules: {
    "layer-boundaries": layerBoundaries,
    "no-raw-fs-mutation": noRawFsMutation,
    "no-hardcoded-secrets-or-user-paths": noHardcodedSecretsOrUserPaths,
    "no-double-cast": noDoubleCast,
    "no-empty-catch": noEmptyCatch,
    "no-console-in-lib": noConsoleInLib,
    "kebab-case-filename": kebabCaseFilename,
    "require-schema-describe": requireSchemaDescribe,
  },
};

export default plugin;
