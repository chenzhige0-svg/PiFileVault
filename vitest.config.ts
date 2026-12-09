import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

function fromRoot(relativePath: string): string {
  return fileURLToPath(new URL(relativePath, import.meta.url));
}

export default defineConfig({
  resolve: {
    alias: {
      "@pifv/shared": fromRoot("./packages/shared/src/index.ts"),
      "@pifv/fs-guard": fromRoot("./packages/fs-guard/src/index.ts"),
      "@pifv/watcher": fromRoot("./packages/watcher/src/index.ts"),
      "@pifv/pipeline": fromRoot("./packages/pipeline/src/index.ts"),
      "@pifv/pi-bridge": fromRoot("./packages/pi-bridge/src/index.ts"),
      "@pifv/api-contract": fromRoot("./packages/api-contract/src/index.ts"),
      "@pifv/server": fromRoot("./packages/server/src/index.ts"),
      "@pifv/pi-file-tools/guard": fromRoot("./extensions/pi-file-tools/src/guard.ts"),
    },
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "extensions/*/test/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    reporters: ["default"],
  },
});
