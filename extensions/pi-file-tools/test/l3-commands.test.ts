import { describe, expect, it } from "vitest";

import { L3_COMMANDS, parseCommandText, resolveCommand } from "../src/l3-commands.js";

describe("L3 command catalog", () => {
  it("resolves canonical names and aliases", () => {
    expect(resolveCommand("clear", " now ")?.descriptor.name).toBe("clear");
    expect(resolveCommand("/new", "")?.descriptor.name).toBe("clear");
    expect(resolveCommand("name", "Renamed")?.descriptor.name).toBe("rename");
    expect(resolveCommand("/compact", "keep recent files")?.args).toBe("keep recent files");
  });

  it("returns undefined for unknown commands and empty names", () => {
    expect(resolveCommand("missing", "")).toBeUndefined();
    expect(resolveCommand("/", "")).toBeUndefined();
    expect(resolveCommand("apply", "plan_1")).toBeUndefined();
  });

  it("marks /clear as a confirmed idle command", () => {
    const clear = L3_COMMANDS.find((command) => command.name === "clear");
    expect(clear?.requiresConfirmation).toBe(true);
    expect(clear?.requiresIdle).toBe(true);
    expect(clear?.aliases).toContain("new");
  });

  it("parses only slash-prefixed command text", () => {
    expect(parseCommandText("/status")).toEqual({ name: "status", args: "" });
    expect(parseCommandText("/rename  Quarterly report ")).toEqual({
      name: "rename",
      args: "Quarterly report",
    });
    expect(parseCommandText("please /status")).toBeUndefined();
    expect(parseCommandText("/Foo")).toBeUndefined();
  });
});
