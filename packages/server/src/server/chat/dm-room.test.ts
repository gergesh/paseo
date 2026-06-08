import { describe, expect, it } from "vitest";
import { dmRoomName } from "./dm-room.js";

describe("dm-room helpers", () => {
  it("derives a deterministic, order-independent room name", () => {
    expect(dmRoomName("bravo", "alpha")).toBe("dm:alpha+bravo");
    expect(dmRoomName("alpha", "bravo")).toBe(dmRoomName("bravo", "alpha"));
  });
});
