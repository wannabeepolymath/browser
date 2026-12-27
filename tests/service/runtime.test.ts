import { expect, test } from "bun:test";
import { checkServiceRuntime } from "../../apps/service";
import { devDependencies } from "../../package.json";

test("service startup rejects the old runtime and explains how to use the project Bun", () => {
  expect(() => checkServiceRuntime("1.3.1")).toThrow("bun run service");
});

test("service startup accepts the project runtime and later releases", () => {
  expect(() => checkServiceRuntime(devDependencies.bun)).not.toThrow();
  expect(() => checkServiceRuntime("2.0.0")).not.toThrow();
});
