import { describe, expect, it } from "vitest";

import { appendPifvContext } from "../src/l3-context.js";

describe("L3 system-prompt context", () => {
  it("appends one bounded context block to the system prompt", () => {
    const first = appendPifvContext("BASE PROMPT", "TAXONOMY\nVAULT TREE");
    expect(first).toContain("BASE PROMPT");
    expect(first).toContain("TAXONOMY");
    expect(first).toContain("VAULT TREE");
    expect(first.match(/PIFV_CONTEXT_START/g)).toHaveLength(1);
  });

  it("replaces the previous block instead of accumulating it", () => {
    const first = appendPifvContext("BASE PROMPT", "OLD CONTEXT");
    const second = appendPifvContext(first, "NEW CONTEXT");
    expect(second).toContain("BASE PROMPT");
    expect(second).toContain("NEW CONTEXT");
    expect(second).not.toContain("OLD CONTEXT");
    expect(second.match(/PIFV_CONTEXT_START/g)).toHaveLength(1);
    expect(second.match(/PIFV_CONTEXT_END/g)).toHaveLength(1);
  });

  it("works when the host starts with an empty system prompt", () => {
    const prompt = appendPifvContext("", "CONTEXT");
    expect(prompt.startsWith("<!-- PIFV_CONTEXT_START -->")).toBe(true);
    expect(prompt.endsWith("<!-- PIFV_CONTEXT_END -->")).toBe(true);
  });
});
