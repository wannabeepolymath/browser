import { expect, test } from "bun:test";
import { join } from "node:path";
import { actionRequest, operations } from "../packages/protocol";

const python = Bun.which("python3");
if (!python) {
  test.skip("Python client requires python3 on PATH", () => {});
} else {
  test("Python method and action docs match the agent protocol", () => {
    const script = `
import browzer as b
docs = [getattr(b._Client, name).__doc__ for name in b._OPERATIONS]
docs.extend(line.strip() for line in b._Client.act.__doc__.splitlines() if " -> " in line)
for doc in docs:
    signature, result = doc.split(" -> ")
    assert result
    print(signature)
`;
    const docs = Bun.spawnSync([python, "-B", "-c", script], {
      cwd: join(import.meta.dir, "../packages/python"),
    });
    expect(docs.exitCode, docs.stderr.toString()).toBe(0);
    function signature(name: string, fields: Record<string, { isOptional(): boolean }>) {
      const required: string[] = [];
      const optional: string[] = [];
      for (const [key, field] of Object.entries(fields)) {
        if (field.isOptional()) optional.push(`${key}?`);
        else required.push(key);
      }
      return `${name}(${[...required, ...optional].join(", ")})`;
    }
    const expected = Object.entries(operations)
      .filter(([, op]) => op.role !== "human")
      .map(([name, { input }]) =>
        signature(name, "shape" in input ? input.shape : input.unwrap().shape),
      );
    for (const { shape } of actionRequest.shape.action.options) {
      const { kind, ...fields } = shape;
      for (const name of "options" in kind ? kind.options : [kind.value])
        expected.push(signature(name, fields));
    }
    expect(docs.stdout.toString().trim().split("\n").sort()).toEqual(expected.sort());
  });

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
