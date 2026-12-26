// This entry has no package or application imports. Never load code from the
// archive as a JS module, inherit a loader or supply a WASI/import object.
import { parentPort, workerData } from "node:worker_threads";

// Node exposes WebAssembly at runtime but the server excludes DOM declarations.
declare const WebAssembly: {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (module: object) => { exports: Record<string, unknown> };
  readonly Memory: new (options: { initial: number }) => { readonly buffer: ArrayBuffer };
};

export interface BehaviorWorkerData {
  readonly bytes: Uint8Array;
  readonly request: Uint8Array;
  readonly outputLimit: number;
}

// The host transfers its private, preflighted copy. Compilation, allocation,
// reducer execution and the bounded copy all share one wall-time budget.
function invoke({ bytes, request, outputLimit }: BehaviorWorkerData) {
  const { memory, alloc, reduce } = new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports;
  if (
    !(memory instanceof WebAssembly.Memory) ||
    typeof alloc !== "function" ||
    typeof reduce !== "function"
  ) {
    return null;
  }
  const address: unknown = alloc(request.length);
  if (
    typeof address !== "number" ||
    address < 0 ||
    address + request.length > memory.buffer.byteLength
  )
    return null;
  new Uint8Array(memory.buffer, address, request.length).set(request);

  const result: unknown = reduce(address, request.length);
  if (typeof result !== "bigint") return null;
  const pointer = Number(result >> 32n);
  const length = Number(result & 0xffff_ffffn);
  // Re-read after each call. A legal memory.grow detaches the old buffer.
  const buffer = memory.buffer;
  if (pointer < 0 || !length || length > outputLimit || pointer + length > buffer.byteLength)
    return null;
  return new Uint8Array(buffer, pointer, length).slice();
}

try {
  const result = invoke(workerData);
  parentPort?.postMessage(result, result ? [result.buffer] : []);
} catch {
  // Neither trap messages nor native stack traces cross into server diagnostics.
  parentPort?.postMessage(null, []);
}
