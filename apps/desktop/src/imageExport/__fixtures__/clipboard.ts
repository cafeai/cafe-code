import type * as Electron from "electron";
import { expect, type Mock } from "vitest";

// Electron 45 requires actual ClipboardItem instances. Keep the constructor
// arguments intact so tests inspect the exact formats and bytes committed by
// the single write without reading or modifying the host clipboard.
export class ClipboardItem {
  readonly data: Record<string, Blob>;
  constructor(data: Record<string, Blob>) {
    this.data = data;
  }
}

export async function expectImageWrite(
  write: Mock<Electron.Clipboard["write"]>,
  format: string,
  bytes: Uint8Array,
) {
  expect(write).toHaveBeenCalledExactlyOnceWith([expect.any(ClipboardItem)]);
  const item = write.mock.calls[0]![0][0];
  if (!(item instanceof ClipboardItem)) throw new Error("Expected an Electron clipboard item");
  expect(Object.keys(item.data)).toEqual([format]);
  const blob = item.data[format]!;
  expect(blob).toBeInstanceOf(Blob);
  expect(blob.type).toBe(format === "image/png" ? "image/png" : "image/gif");
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
}
