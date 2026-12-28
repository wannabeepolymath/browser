import { expect, test } from "bun:test";
import { join } from "node:path";
import { operations } from "../packages/protocol";

const python = Bun.which("python3");
if (!python) {
  test.skip("Python client requires python3 on PATH", () => {});
} else {
  test("Python agent client speaks the service protocol", () => {
    const methods = Object.fromEntries(
      Object.entries(operations).map(([name, op]) => [name, op.role !== "human"]),
    );
    const result = Bun.spawnSync([python, "-B", "-m", "unittest", "test_browzer.ClientTests"], {
      cwd: join(import.meta.dir, "../packages/python"),
      env: { ...process.env, BROWZER_TEST_METHODS: JSON.stringify(methods) },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });
}
