// The server targets Node without lib.dom. Declare only the engine operation
// available to the ZIP reader. Compilation and instantiation belong to the worker.
declare const WebAssembly: { validate(bytes: Uint8Array): boolean };

export const MAX_BEHAVIOR_MODULE_BYTES = 128 * 1024;
const MAX_MEMORY_PAGES = 16; // 64 KiB per wasm32 page, independent of the JS heap.
const MAX_TABLE_ENTRIES = 256;
const I32 = 0x7f;
const I64 = 0x7e;
const names = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function invalid(): never {
  throw new Error("Invalid behavior program");
}

// Read only the resource declarations and ABI. V8 verifies the binary grammar,
// section ordering, indices and instructions without compiling or running code.
class Reader {
  private readonly bytes: Uint8Array;
  private offset = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  get done() {
    return this.offset === this.bytes.length;
  }

  byte(): number {
    return this.bytes[this.offset++] ?? invalid();
  }

  // Unsigned LEB128 may be padded to five bytes. Avoid signed bitwise shifts
  // folding a large offset or section size back into the admitted range.
  u32(maximum = 0xffff_ffff): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      value += (byte & 0x7f) * 2 ** shift;
      if (value > maximum) invalid();
      if (byte < 0x80) return value;
    }
    return invalid();
  }

  data(): Uint8Array {
    const size = this.u32();
    const start = this.offset;
    this.offset += size;
    if (this.offset > this.bytes.length) invalid();
    return this.bytes.subarray(start, this.offset);
  }

  // Only ordinary numeric function signatures. GC types could allocate
  // independently of linear memory and introduce recursive type graphs.
  numbers(maximum: number): number[] {
    const count = this.u32(maximum);
    const types: number[] = [];
    for (let i = 0; i < count; i++) {
      const type = this.byte();
      if (type < 0x7c || type > I32) invalid();
      types.push(type);
    }
    return types;
  }

  limits(maximum: number) {
    // Only wasm32 with an explicit maximum. Shared, 64-bit and grow-without-
    // limit declarations all use different flags.
    if (this.byte() !== 1) invalid();
    const initial = this.u32(maximum);
    if (this.u32(maximum) < initial) invalid();
  }
}

function preflight(bytes: Uint8Array) {
  if (bytes.length > MAX_BEHAVIOR_MODULE_BYTES || bytes.length < 8) invalid();
  const module = new Reader(bytes.subarray(8));
  const signatures: ("alloc" | "reduce" | undefined)[] = [];
  const functions: number[] = [];
  const missing = new Set(["memory", "alloc", "reduce"]);
  let sections = 0;

  while (!module.done) {
    if (++sections > 128) invalid();
    const id = module.byte();
    const section = new Reader(module.data());
    switch (id) {
      case 0: // Custom sections have no execution authority.
      case 6: // Globals
      case 9: // Element segments
      case 11: // Data
      case 12: // Data count
        continue;
      case 1: {
        const count = section.u32(256);
        for (let i = 0; i < count; i++) {
          if (section.byte() !== 0x60) invalid();
          const parameters = section.numbers(32);
          const results = section.numbers(8);
          const scalar = results.length === 1 && parameters.every((type) => type === I32);
          if (scalar && parameters.length === 1 && results[0] === I32) signatures.push("alloc");
          else if (scalar && parameters.length === 2 && results[0] === I64)
            signatures.push("reduce");
          else signatures.push(undefined);
        }
        break;
      }
      case 2: // No imports of any kind, including WASI and imported memories.
        if (section.u32() !== 0) invalid();
        break;
      case 3: {
        const count = section.u32(1024);
        for (let i = 0; i < count; i++) functions.push(section.u32());
        break;
      }
      case 4: // A compiler may emit a private funcref table for indirect calls.
        if (section.u32(1)) {
          if (section.byte() !== 0x70) invalid();
          section.limits(MAX_TABLE_ENTRIES);
        }
        break;
      case 5:
        if (section.u32() !== 1) invalid();
        section.limits(MAX_MEMORY_PAGES);
        break;
      case 7: {
        const count = section.u32(64);
        for (let i = 0; i < count; i++) {
          const name = names.decode(section.data());
          const kind = section.byte();
          const index = section.u32();
          if (!missing.delete(name)) continue;
          if (name === "memory") {
            if (kind !== 2 || index !== 0) invalid();
          } else {
            const signature = functions[index];
            if (kind !== 0 || signature === undefined || signatures[signature] !== name) invalid();
          }
        }
        break;
      }
      case 10: {
        // A few bytes can request a very large number of locals. Bound the
        // expanded count before asking the engine to validate each body.
        const count = section.u32(1024);
        for (let i = 0; i < count; i++) {
          const body = new Reader(section.data());
          const groups = body.u32(256);
          let locals = 0;
          for (let j = 0; j < groups; j++) {
            locals += body.u32(256 - locals);
            const type = body.byte();
            if (type < 0x7c || type > I32) invalid();
          }
        }
        break;
      }
      default: // Start function, exception tags or an unsupported section.
        invalid();
    }
    if (!section.done) invalid();
  }
  if (missing.size || !WebAssembly.validate(bytes)) invalid();
}

export function validateBehaviorModule(bytes: Uint8Array): void {
  try {
    preflight(bytes);
  } catch {
    // A decoder or engine exception can contain attacker-controlled names.
    invalid();
  }
}
