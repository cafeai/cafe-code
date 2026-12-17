import { describe, assert, it } from "vitest";
import { isWindowsPlatform, newThreadId } from "./utils";

const CAFE_THREAD_ID_RE =
  /^cafe_thread_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("isWindowsPlatform", () => {
  it("matches Windows platform identifiers", () => {
    assert.isTrue(isWindowsPlatform("Win32"));
    assert.isTrue(isWindowsPlatform("Windows"));
    assert.isTrue(isWindowsPlatform("windows_nt"));
  });

  it("does not match darwin", () => {
    assert.isFalse(isWindowsPlatform("darwin"));
  });
});

describe("newThreadId", () => {
  it("prefixes newly generated thread IDs with cafe_thread_", () => {
    assert.match(newThreadId(), CAFE_THREAD_ID_RE);
  });
});
