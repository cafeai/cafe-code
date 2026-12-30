import { parentPort, workerData } from "node:worker_threads";
import { runDatabaseJob, type DatabaseJob } from "./database.ts";

// Only a private worker started by the trusted main process receives a plan.
// Nothing in this module accepts a renderer path or renderer-owned SQL.
const send = parentPort?.postMessage.bind(parentPort);
try {
  send?.(runDatabaseJob(workerData as DatabaseJob));
} catch {
  send?.(null);
}
