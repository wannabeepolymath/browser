import { join } from "node:path";

export function servicePaths(root: string, resources?: string) {
  if (!resources)
    return {
      bun: join(root, "../../node_modules/.bin/bun"),
      entry: join(root, "service-child.ts"),
      env: {},
    };
  const service = join(resources, "service");
  return {
    bun: join(service, "bun"),
    entry: join(service, "service-child.js"),
    env: { PLAYWRIGHT_BROWSERS_PATH: join(service, "browsers") },
  };
}
