import { expect, it } from "vitest";
import { ROTATED_MP4, WEBM } from "./videoClips.fixture.ts";
import { parseVideoContainer } from "@cafecode/shared/videoContainer";

const parse = (bytes: Uint8Array) => {
  let reads = 0;
  let largest = 0;
  return parseVideoContainer(async (offset, length) => {
    reads++;
    const part = bytes.subarray(offset, offset + length);
    largest = Math.max(largest, part.length);
    return part;
  }, bytes.length).then((header) => ({ header, reads, largest }));
};
const box = (type: string, ...payload: Uint8Array[]) => {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
};
const element = (id: string, body: Uint8Array) =>
  Buffer.concat([Buffer.from(id, "hex"), Buffer.from([0x80 | body.length]), body]);

it("reads the displayed size of real MP4, QuickTime and WebM files", async () => {
  const mp4 = await parse(ROTATED_MP4);
  expect(mp4.header).toEqual({ mimeType: "video/mp4", width: 36, height: 64 });
  // Only structure is read, never the media data itself.
  expect(mp4.largest).toBeLessThanOrEqual(44);
  const quicktime = Buffer.from(ROTATED_MP4);
  quicktime.write("qt  ", 8, "latin1");
  expect((await parse(quicktime)).header?.mimeType).toBe("video/quicktime");
  expect((await parse(WEBM)).header).toEqual({ mimeType: "video/webm", width: 64, height: 36 });
});

it("accepts a live recording whose WebM segment size was never written", async () => {
  const live = Buffer.from(WEBM);
  const segment = live.indexOf(Buffer.from("18538067", "hex"));
  expect(live[segment + 4]).toBe(0x01);
  live.fill(0xff, segment + 5, segment + 12);
  expect((await parse(live)).header).toEqual({ mimeType: "video/webm", width: 64, height: 36 });
});

it("refuses partly written videos", async () => {
  for (const clip of [ROTATED_MP4, WEBM])
    for (const kept of [0.25, 0.5, 0.95])
      expect((await parse(clip.subarray(0, Math.floor(clip.length * kept)))).header).toBeNull();
});

it("refuses audio, images, other containers and disguised content", async () => {
  const audio = Buffer.from(ROTATED_MP4);
  // The encoder banner also contains "vide", so address the handler field.
  audio.write("soun", audio.indexOf("hdlr") + 12, "latin1");
  const matroska = Buffer.concat([
    element("1a45dfa3", element("4282", Buffer.from("matroska"))),
    WEBM.subarray(WEBM.indexOf(Buffer.from("18538067", "hex"))),
  ]);
  for (const bytes of [
    audio,
    matroska,
    box("ftyp", Buffer.from("avif\0\0\0\0avif")),
    Buffer.from("<html><script>alert(1)</script></html>"),
    Buffer.from("tiny"),
    Buffer.alloc(0),
  ])
    expect((await parse(bytes)).header).toBeNull();
});

it("bounds the work a crafted file can request", async () => {
  const many = Buffer.concat([
    box("ftyp", Buffer.from("isom")),
    ...Array.from({ length: 50_000 }, () => box("free")),
  ]);
  const result = await parse(many);
  expect(result.header).toBeNull();
  expect(result.reads).toBeLessThan(17_000);
  // A 64-bit box size larger than the file must not become a seek target.
  const huge = Buffer.concat([
    box("ftyp", Buffer.from("isom")),
    Buffer.from("000000016d6f6f76ffffffffffffffff", "hex"),
  ]);
  expect((await parse(huge)).header).toBeNull();
  const oversized = Buffer.from(ROTATED_MP4);
  oversized.writeUInt32BE(20_000 * 65_536, oversized.indexOf("tkhd") + 4 + 76);
  expect((await parse(oversized)).header).toBeNull();
});
