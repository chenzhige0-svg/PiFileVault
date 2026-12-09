import { describe, expect, it } from "vitest";

import { createL3ToolDefinitions } from "@pifv/pi-file-tools";

describe("L3 package entrypoint", () => {
  it("exposes the shared tool registry used by ServerHost", () => {
    expect(typeof createL3ToolDefinitions).toBe("function");
  });
});
