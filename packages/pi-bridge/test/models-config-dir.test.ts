import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, it, vi } from "vitest";

import { createStructuredExtractor } from "@pifv/pi-bridge";

import { createPiSdkSessionFactory } from "../src/pi-sdk-session.js";

vi.mock("../src/pi-sdk-session.js", () => ({ createPiSdkSessionFactory: vi.fn(() => vi.fn()) }));

const config = { command: "pi", args: [], timeoutMs: 1_000 };

it("forwards configDir so pi reads <configDir>/models.json", () => {
  createStructuredExtractor(config, "/repo", "/repo/config");
  expect(vi.mocked(createPiSdkSessionFactory)).toHaveBeenLastCalledWith(config, "/repo", {
    configDir: "/repo/config",
  });
});

it("keeps pi's global models.json when no configDir is given", () => {
  createStructuredExtractor(config, "/repo");
  expect(vi.mocked(createPiSdkSessionFactory)).toHaveBeenLastCalledWith(config, "/repo", {});
});

it("never commits a literal gateway key in config/models.json", async () => {
  const text = await readFile(path.resolve("config", "models.json"), "utf8");
  const apiKey = /"apiKey"\s*:\s*"([^"]*)"/.exec(text)?.[1];
  expect(apiKey).toMatch(/^[$!]/);
});
