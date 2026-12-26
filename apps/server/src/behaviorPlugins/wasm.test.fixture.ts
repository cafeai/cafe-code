// Small real wasm32 modules keep failure tests independent of Rust, WAT tools
// and the production parser. The alloc and reduce exports use the public ABI.
interface Fixture {
  readonly mode?:
    | "success"
    | "trap"
    | "loop"
    | "event-trap"
    | "command-trap"
    | "command-loop"
    | "migrate-trap"
    | "migrate-loop"
    | "alloc-loop"
    | "grow";
  readonly output?: string | Uint8Array;
  readonly outputAddress?: number;
  readonly outputLength?: number;
  readonly inputAddress?: number;
  readonly sections?: Readonly<Record<number, readonly number[]>>;
}

function leb(value: bigint, signed = false) {
  const bytes: number[] = [];
  while (value >= (signed ? 64n : 128n)) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return bytes;
}

function vector(bytes: readonly number[] | Uint8Array) {
  return [...leb(BigInt(bytes.length)), ...bytes];
}

function constant(value: bigint) {
  return [0x42, ...leb(value, true)];
}

const forever = [0x03, 0x40, 0x0c, 0, 0x0b]; // loop { br 0 }

function trapIfFound(pattern: string, operation = [0]) {
  // Scan the compact fixture JSON for an eight-byte marker. Our alloc returns
  // zero and the request is followed by zeroes well before the data segment.
  return [
    0x03,
    0x40, // loop
    0x20,
    0,
    0x29,
    0,
    0, // i64.load(local.get 0)
    ...constant(Buffer.from(pattern).readBigUInt64LE()),
    0x51,
    0x04,
    0x40,
    ...operation,
    0x0b, // run the failure fixture only for this input
    0x20,
    0,
    0x41,
    1,
    0x6a,
    0x22,
    0, // ++address
    0x20,
    1,
    0x49,
    0x0d,
    0, // br_if address < length
    0x0b,
  ];
}

export function behaviorWasmFixture({
  mode = "success",
  output = '{"state":"ok","view":[{"type":"text","text":"OK"}]}',
  inputAddress = 0,
  outputAddress = 32768,
  outputLength,
  sections = {},
}: Fixture = {}) {
  const bytes = typeof output === "string" ? Buffer.from(output) : output;
  const result = (BigInt(outputAddress) << 32n) | BigInt(outputLength ?? bytes.length);
  const modes = {
    success: [],
    trap: [0],
    loop: forever,
    "alloc-loop": [],
    "event-trap": trapIfFound('":"turn.'),
    "command-trap": trapIfFound('"command'),
    "command-loop": trapIfFound('"command', forever),
    "migrate-trap": trapIfFound('"migrate'),
    "migrate-loop": trapIfFound('"migrate', forever),
    grow: [0x41, 1, 0x40, 0, 0x1a], // memory.grow(1), drop old size
  };
  const contents: Record<number, readonly number[]> = {
    1: [3, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7e, 0x60, 0, 0],
    3: [3, 0, 1, 2],
    5: [1, 1, 2, 4],
    7: [
      3,
      ...vector(Buffer.from("memory")),
      2,
      0,
      ...vector(Buffer.from("alloc")),
      0,
      0,
      ...vector(Buffer.from("reduce")),
      0,
      1,
    ],
    10: [
      3,
      ...vector([
        0,
        ...(mode === "alloc-loop" ? forever : []),
        0x41,
        ...leb(BigInt(inputAddress), true),
        0x0b,
      ]),
      ...vector([0, ...modes[mode], ...constant(result), 0x0b]),
      ...vector([0, 0, 0x0b]), // valid () -> () start target for rejection tests
    ],
    11: [1, 0, 0x41, ...leb(32768n, true), 0x0b, ...vector(bytes)],
    ...sections,
  };
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...Object.entries(contents).flatMap(([id, content]) => [Number(id)].concat(vector(content))),
  ]);
}
