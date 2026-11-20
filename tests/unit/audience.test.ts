import { describe, it, expect } from "vitest";
import { parseAudience, effectiveCampuses, validateMessage } from "@/lib/audience";

const base = { groups: ["STAFF"], campusIds: [], gradeLevelIds: [], sectionIds: [], roleIds: [] };

describe("parseAudience", () => {
  it("needs at least one known group", () => {
    expect(parseAudience({ ...base, groups: [] })).toMatchObject({ ok: false });
    expect(parseAudience({ ...base, groups: ["EVERYONE"] })).toMatchObject({ ok: false });
    expect(parseAudience(base)).toMatchObject({ ok: true });
  });
  it("only lets grades and sections narrow families, and roles narrow staff", () => {
    expect(parseAudience({ ...base, gradeLevelIds: ["g1"] })).toMatchObject({ ok: false });
    expect(parseAudience({ ...base, groups: ["GUARDIANS"], gradeLevelIds: ["g1"] })).toMatchObject({ ok: true });
    expect(parseAudience({ ...base, groups: ["STUDENTS"], roleIds: ["r1"] })).toMatchObject({ ok: false });
  });
  it("rejects malformed ids and de-duplicates", () => {
    expect(parseAudience({ ...base, campusIds: ["a b"] })).toMatchObject({ ok: false });
    const r = parseAudience({ ...base, groups: ["STAFF", "STAFF"], campusIds: ["c1", "c1"] });
    expect(r.ok && r.audience.groups).toEqual(["STAFF"]);
    expect(r.ok && r.audience.campusIds).toEqual(["c1"]);
  });
});

describe("effectiveCampuses", () => {
  it("defaults to everything allowed and refuses anything outside it", () => {
    expect(effectiveCampuses([], ["a", "b"])).toEqual({ ok: true, campusIds: ["a", "b"] });
    expect(effectiveCampuses(["a"], ["a", "b"])).toEqual({ ok: true, campusIds: ["a"] });
    expect(effectiveCampuses(["c"], ["a", "b"])).toMatchObject({ ok: false });
    expect(effectiveCampuses([], [])).toMatchObject({ ok: false });
  });
});

describe("validateMessage", () => {
  it("holds emergencies to a short body and a recorded reason", () => {
    expect(validateMessage("NOTICE", "Hello", "x".repeat(4000), "")).toBeNull();
    expect(validateMessage("EMERGENCY", "Alert", "x".repeat(400), "real fire")).toMatch(/limit is 320/);
    expect(validateMessage("EMERGENCY", "Alert", "Evacuate", "")).toMatch(/why/);
    expect(validateMessage("EMERGENCY", "Alert", "Evacuate", "real fire")).toBeNull();
    expect(validateMessage("NOTICE", "Hi", "text", "")).toMatch(/title/);
  });
});
