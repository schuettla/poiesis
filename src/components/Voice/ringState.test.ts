import { describe, expect, it } from "vitest";
import { ringForFloor } from "./ringState";

describe("ringForFloor (VXP-1)", () => {
  it("follows whoever has the floor and works in between", () => {
    expect(ringForFloor("starting")).toBe("processing");
    expect(ringForFloor("listening")).toBe("listening");
    expect(ringForFloor("user_speaking")).toBe("listening");
    expect(ringForFloor("thinking")).toBe("processing");
    expect(ringForFloor("speaking")).toBe("speaking");
  });

  it("rests while the mic is muted, but still shows the answer", () => {
    expect(ringForFloor("listening", true)).toBe("idle");
    expect(ringForFloor("thinking", true)).toBe("processing");
    expect(ringForFloor("speaking", true)).toBe("speaking");
  });
});
