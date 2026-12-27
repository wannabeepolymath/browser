import { workload } from "./workload";

const result = await workload();
await Bun.write("results/parallel.json", JSON.stringify(result, null, 2));
console.log(result);
