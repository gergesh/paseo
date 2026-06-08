import { describe, expect, it } from "vitest";
import { dmParticipants, dmRoomName, isDmRoomName } from "./dm-room.js";

describe("dm-room helpers", () => {
  it("derives a deterministic, order-independent room name", () => {
    expect(dmRoomName("bravo", "alpha")).toBe("dm:alpha+bravo");
    expect(dmRoomName("alpha", "bravo")).toBe(dmRoomName("bravo", "alpha"));
  });
  it("recognizes dm room names and extracts participants", () => {
    expect(isDmRoomName("dm:alpha+bravo")).toBe(true);
    expect(isDmRoomName("general")).toBe(false);
    expect(dmParticipants("dm:alpha+bravo")).toEqual(["alpha", "bravo"]);
    expect(dmParticipants("general")).toEqual([]);
  });
});
