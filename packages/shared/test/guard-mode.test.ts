import { describe, expect, it } from "vitest";

import { GUARD_MODES, isGuardMode, resolveGuardMode } from "../src/guard-mode.js";

describe("guard modes", () => {
  it("lists exactly the three supported modes", () => {
    expect(GUARD_MODES).toEqual(["safe", "dev", "unrestricted"]);
    expect(isGuardMode("safe")).toBe(true);
    expect(isGuardMode("dev")).toBe(true);
    expect(isGuardMode("unrestricted")).toBe(true);
    expect(isGuardMode("strict")).toBe(false);
    expect(isGuardMode("")).toBe(false);
  });

  it("defaults to safe when nothing is set", () => {
    expect(resolveGuardMode({})).toBe("safe");
  });

  it("prefers PIFV_GUARD_MODE over the legacy PIFV_GUARD_STRICT flag", () => {
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "unrestricted", PIFV_GUARD_STRICT: "0" })).toBe(
      "unrestricted",
    );
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "safe", PIFV_GUARD_STRICT: "0" })).toBe("safe");
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "dev" })).toBe("dev");
  });

  it("maps PIFV_GUARD_STRICT=0 to dev and never to unrestricted", () => {
    expect(resolveGuardMode({ PIFV_GUARD_STRICT: "0" })).toBe("dev");
    expect(resolveGuardMode({ PIFV_GUARD_STRICT: "1" })).toBe("safe");
    expect(resolveGuardMode({ PIFV_GUARD_STRICT: "unrestricted" })).toBe("safe");
  });

  it("falls back to safe for an unknown PIFV_GUARD_MODE value", () => {
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "unrestricted " })).toBe("unrestricted");
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "yolo" })).toBe("safe");
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "UNRESTRICTED" })).toBe("safe");
    expect(resolveGuardMode({ PIFV_GUARD_MODE: "", PIFV_GUARD_STRICT: "0" })).toBe("dev");
  });
});
