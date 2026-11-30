import { describe, it, expect } from "vitest";
import { parseQuestions, validateFormDefinition, validateAnswers, summarize, formIsOpen, csvCell, LIMITS, type Question } from "@/lib/forms";

const q = (over: Partial<Question> & { id: string; type: Question["type"] }): Question => ({ label: "A question", required: false, ...over });

describe("parseQuestions", () => {
  it("accepts a JSON string or an array and trims option text", () => {
    const r = parseQuestions(JSON.stringify([{ id: "q1", type: "CHOICE", label: "Pick", required: true, options: [" A ", "B", ""] }]));
    expect(r).toEqual({ ok: true, questions: [{ id: "q1", type: "CHOICE", label: "Pick", required: true, options: ["A", "B"] }] });
  });
  it("rejects unreadable input, unknown types, short labels, bad ids and duplicate ids", () => {
    expect(parseQuestions("not json")).toMatchObject({ ok: false });
    expect(parseQuestions({})).toMatchObject({ ok: false });
    expect(parseQuestions([{ id: "q1", type: "NOPE", label: "xx" }])).toMatchObject({ ok: false, error: expect.stringMatching(/unknown type/) });
    expect(parseQuestions([{ id: "q1", type: "TEXT", label: "x" }])).toMatchObject({ ok: false, error: expect.stringMatching(/wording/) });
    expect(parseQuestions([{ id: "../x", type: "TEXT", label: "Fine" }])).toMatchObject({ ok: false, error: expect.stringMatching(/invalid id/) });
    expect(parseQuestions([{ id: "q1", type: "TEXT", label: "Fine" }, { id: "q1", type: "TEXT", label: "Fine" }])).toMatchObject({ ok: false, error: expect.stringMatching(/invalid id/) });
  });
  it("needs 2 to 12 distinct options for a choice question", () => {
    expect(parseQuestions([{ id: "q1", type: "CHOICE", label: "Pick", options: ["only"] }])).toMatchObject({ ok: false });
    expect(parseQuestions([{ id: "q1", type: "MULTI", label: "Pick", options: ["a", "a"] }])).toMatchObject({ ok: false, error: expect.stringMatching(/twice/) });
    expect(parseQuestions([{ id: "q1", type: "MULTI", label: "Pick", options: Array.from({ length: 13 }, (_, i) => `o${i}`) }])).toMatchObject({ ok: false });
  });
  it("caps the number of questions", () => {
    const many = Array.from({ length: LIMITS.questions + 1 }, (_, i) => ({ id: `q${i + 1}`, type: "TEXT", label: "Fine" }));
    expect(parseQuestions(many)).toMatchObject({ ok: false, error: expect.stringMatching(/at most/) });
  });
});

describe("validateFormDefinition", () => {
  const one = [q({ id: "q1", type: "TEXT" })];
  it("needs a title, and a survey or form needs a question", () => {
    expect(validateFormDefinition("SURVEY", "ab", "", one)).toMatch(/title/);
    expect(validateFormDefinition("SURVEY", "Term survey", "", [])).toMatch(/at least one question/);
    expect(validateFormDefinition("FORM", "Medical update", "", [])).toMatch(/at least one question/);
    expect(validateFormDefinition("SURVEY", "Term survey", "", one)).toBeNull();
  });
  it("a consent request needs an explanation but no questions", () => {
    expect(validateFormDefinition("CONSENT", "Museum trip", "short", [])).toMatch(/agree to/);
    expect(validateFormDefinition("CONSENT", "Museum trip", "A day trip to the museum on 5 May.", [])).toBeNull();
  });
});

describe("validateAnswers", () => {
  const qs: Question[] = [
    q({ id: "q1", type: "CHOICE", label: "Colour", required: true, options: ["Red", "Blue"] }),
    q({ id: "q2", type: "MULTI", label: "Fruit", options: ["Apple", "Pear"] }),
    q({ id: "q3", type: "RATING", label: "Rate" }),
    q({ id: "q4", type: "YES_NO", label: "Happy" }),
    q({ id: "q5", type: "TEXT", label: "Note" }),
  ];
  it("keeps valid answers and ignores unknown question ids", () => {
    const r = validateAnswers("SURVEY", qs, { q1: "Red", q2: ["Apple", "Apple"], q3: "4", q4: "Yes", q5: "  hi  ", zzz: "ignored" }, null);
    expect(r).toEqual({ ok: true, decision: null, answers: { q1: "Red", q2: ["Apple"], q3: 4, q4: "Yes", q5: "hi" } });
  });
  it("requires required questions and rejects values that are not options", () => {
    expect(validateAnswers("SURVEY", qs, {}, null)).toMatchObject({ ok: false, error: expect.stringMatching(/Colour/) });
    expect(validateAnswers("SURVEY", qs, { q1: "Green" }, null)).toMatchObject({ ok: false });
    expect(validateAnswers("SURVEY", qs, { q1: "Red", q2: ["Kiwi"] }, null)).toMatchObject({ ok: false });
    expect(validateAnswers("SURVEY", qs, { q1: "Red", q3: "6" }, null)).toMatchObject({ ok: false });
    expect(validateAnswers("SURVEY", qs, { q1: "Red", q3: "2.5" }, null)).toMatchObject({ ok: false });
    expect(validateAnswers("SURVEY", qs, { q1: "Red", q4: "Maybe" }, null)).toMatchObject({ ok: false });
  });
  it("treats a whitespace-only answer to a required text question as missing", () => {
    const required = [q({ id: "q1", type: "TEXT", label: "Name", required: true })];
    expect(validateAnswers("FORM", required, { q1: "   " }, null)).toMatchObject({ ok: false });
  });
  it("limits free text length", () => {
    expect(validateAnswers("SURVEY", [q({ id: "q1", type: "TEXT" })], { q1: "x".repeat(LIMITS.text + 1) }, null)).toMatchObject({ ok: false });
  });
  it("a consent request needs a decision, and declining skips required follow-ups", () => {
    const follow = [q({ id: "q1", type: "TEXT", label: "Allergies", required: true })];
    expect(validateAnswers("CONSENT", follow, {}, null)).toMatchObject({ ok: false, error: expect.stringMatching(/agree or decline/) });
    expect(validateAnswers("CONSENT", follow, {}, "MAYBE")).toMatchObject({ ok: false });
    expect(validateAnswers("CONSENT", follow, {}, "AGREE")).toMatchObject({ ok: false, error: expect.stringMatching(/Allergies/) });
    expect(validateAnswers("CONSENT", follow, {}, "DECLINE")).toEqual({ ok: true, decision: "DECLINE", answers: {} });
  });
});

describe("summarize", () => {
  it("counts options, averages ratings and lists text answers", () => {
    const qs: Question[] = [
      q({ id: "q1", type: "CHOICE", options: ["Red", "Blue"] }),
      q({ id: "q2", type: "MULTI", options: ["A", "B"] }),
      q({ id: "q3", type: "RATING" }),
      q({ id: "q4", type: "TEXT" }),
    ];
    const s = summarize(qs, [{ q1: "Red", q2: ["A", "B"], q3: 5, q4: "good" }, { q1: "Red", q2: ["A"], q3: 4 }, { q1: "Blue" }]);
    expect(s[0]).toMatchObject({ answered: 3, counts: { Red: 2, Blue: 1 } });
    expect(s[1]).toMatchObject({ answered: 2, counts: { A: 2, B: 1 } });
    expect(s[2]).toMatchObject({ answered: 2, average: 4.5, counts: { "1": 0, "4": 1, "5": 1 } });
    expect(s[3]).toMatchObject({ answered: 1, texts: ["good"] });
  });
  it("has no average with no answers", () => {
    expect(summarize([q({ id: "q1", type: "RATING" })], [])[0].average).toBeUndefined();
  });
});

describe("formIsOpen", () => {
  const now = new Date("2026-06-01T12:00:00Z");
  it("is open until closed or past its closing date", () => {
    expect(formIsOpen("OPEN", null, now)).toBe(true);
    expect(formIsOpen("OPEN", new Date("2026-06-02T00:00:00Z"), now)).toBe(true);
    expect(formIsOpen("OPEN", new Date("2026-05-31T00:00:00Z"), now)).toBe(false);
    expect(formIsOpen("CLOSED", null, now)).toBe(false);
  });
});

describe("csvCell", () => {
  it("quotes commas, quotes and newlines and neutralises formulas", () => {
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell(["x", "y"])).toBe("x; y");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(4)).toBe("4");
  });
});
