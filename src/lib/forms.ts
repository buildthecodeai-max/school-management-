// Pure rules for forms, surveys and consent requests: what a question looks like, whether a set of answers is
// acceptable, and how the answers are summarised. The database work lives in the server actions.

export const FORM_KINDS = ["SURVEY", "CONSENT", "FORM"] as const;
export type FormKindName = (typeof FORM_KINDS)[number];
export const KIND_LABEL: Record<FormKindName, string> = { SURVEY: "Survey", CONSENT: "Consent request", FORM: "Form" };

export const QUESTION_TYPES = ["TEXT", "LONG_TEXT", "CHOICE", "MULTI", "RATING", "YES_NO"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export const TYPE_LABEL: Record<QuestionType, string> = {
  TEXT: "Short answer", LONG_TEXT: "Long answer", CHOICE: "Choose one", MULTI: "Choose any", RATING: "Rating (1 to 5)", YES_NO: "Yes or no",
};

export const LIMITS = { questions: 30, label: 200, option: 100, optionsMin: 2, optionsMax: 12, text: 500, longText: 3000, title: 120, description: 3000, consentReply: 1000 };
export const MAX_FORM_RECIPIENTS = 5000;

export interface Question {
  id: string;
  type: QuestionType;
  label: string;
  required: boolean;
  options?: string[];
}

export type Answers = Record<string, string | string[] | number>;

const QID = /^q[0-9]{1,3}$/;

export function parseQuestions(raw: unknown): { ok: true; questions: Question[] } | { ok: false; error: string } {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return { ok: false, error: "The questions could not be read. Reload the page and try again." }; }
  }
  if (!Array.isArray(value)) return { ok: false, error: "The questions could not be read. Reload the page and try again." };
  if (value.length > LIMITS.questions) return { ok: false, error: `A form can have at most ${LIMITS.questions} questions.` };
  const out: Question[] = [];
  const seen = new Set<string>();
  for (const [i, q] of value.entries()) {
    const n = i + 1;
    if (!q || typeof q !== "object") return { ok: false, error: `Question ${n} is not valid.` };
    const o = q as Record<string, unknown>;
    const type = String(o.type);
    if (!(QUESTION_TYPES as readonly string[]).includes(type)) return { ok: false, error: `Question ${n} has an unknown type.` };
    const label = String(o.label ?? "").trim();
    if (label.length < 2) return { ok: false, error: `Question ${n} needs wording of at least 2 characters.` };
    if (label.length > LIMITS.label) return { ok: false, error: `Question ${n} is longer than ${LIMITS.label} characters.` };
    const id = String(o.id ?? "");
    if (!QID.test(id) || seen.has(id)) return { ok: false, error: `Question ${n} has an invalid id. Reload the page and try again.` };
    seen.add(id);
    const question: Question = { id, type: type as QuestionType, label, required: o.required === true };
    if (type === "CHOICE" || type === "MULTI") {
      const options = Array.isArray(o.options) ? o.options.map((x) => String(x).trim()).filter(Boolean) : [];
      if (options.length < LIMITS.optionsMin) return { ok: false, error: `Question ${n} needs at least ${LIMITS.optionsMin} options.` };
      if (options.length > LIMITS.optionsMax) return { ok: false, error: `Question ${n} can have at most ${LIMITS.optionsMax} options.` };
      if (options.some((x) => x.length > LIMITS.option)) return { ok: false, error: `An option in question ${n} is longer than ${LIMITS.option} characters.` };
      if (new Set(options).size !== options.length) return { ok: false, error: `Question ${n} has the same option twice.` };
      question.options = options;
    }
    out.push(question);
  }
  return { ok: true, questions: out };
}

/** A form must ask something, except a consent request, which is answered with agree or decline. */
export function validateFormDefinition(kind: FormKindName, title: string, description: string, questions: Question[]): string | null {
  if (title.length < 3 || title.length > LIMITS.title) return `Give the ${KIND_LABEL[kind].toLowerCase()} a title of 3 to ${LIMITS.title} characters.`;
  if (description.length > LIMITS.description) return `The description is longer than ${LIMITS.description} characters.`;
  if (kind === "CONSENT") {
    if (description.length < 10) return "Explain what people are being asked to agree to (at least 10 characters).";
  } else if (questions.length === 0) {
    return "Add at least one question.";
  }
  return null;
}

export function formIsOpen(status: "OPEN" | "CLOSED", closesAt: Date | null, now = new Date()): boolean {
  return status === "OPEN" && (!closesAt || closesAt.getTime() > now.getTime());
}

/** Turns the raw submitted values into clean answers, or says what is wrong. Unknown question ids are ignored. */
export function validateAnswers(
  kind: FormKindName, questions: Question[], input: Record<string, unknown>, decision: string | null,
): { ok: true; answers: Answers; decision: "AGREE" | "DECLINE" | null } | { ok: false; error: string } {
  let dec: "AGREE" | "DECLINE" | null = null;
  if (kind === "CONSENT") {
    if (decision !== "AGREE" && decision !== "DECLINE") return { ok: false, error: "Choose whether you agree or decline." };
    dec = decision;
  }
  const answers: Answers = {};
  for (const q of questions) {
    const v = input[q.id];
    const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
    if (empty) {
      // Declining a consent request does not require the follow-up questions.
      if (q.required && dec !== "DECLINE") return { ok: false, error: `Answer “${q.label}”.` };
      continue;
    }
    switch (q.type) {
      case "TEXT": {
        const s = String(v).trim();
        if (s.length > LIMITS.text) return { ok: false, error: `“${q.label}” is limited to ${LIMITS.text} characters.` };
        if (s) answers[q.id] = s;
        else if (q.required && dec !== "DECLINE") return { ok: false, error: `Answer “${q.label}”.` };
        break;
      }
      case "LONG_TEXT": {
        const s = String(v).trim();
        if (s.length > LIMITS.longText) return { ok: false, error: `“${q.label}” is limited to ${LIMITS.longText} characters.` };
        if (s) answers[q.id] = s;
        else if (q.required && dec !== "DECLINE") return { ok: false, error: `Answer “${q.label}”.` };
        break;
      }
      case "CHOICE": {
        const s = String(v);
        if (!q.options!.includes(s)) return { ok: false, error: `Pick one of the options for “${q.label}”.` };
        answers[q.id] = s;
        break;
      }
      case "MULTI": {
        const list = [...new Set((Array.isArray(v) ? v : [v]).map(String))];
        if (!list.every((x) => q.options!.includes(x))) return { ok: false, error: `Pick only from the options for “${q.label}”.` };
        answers[q.id] = list;
        break;
      }
      case "RATING": {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 1 || n > 5) return { ok: false, error: `Rate “${q.label}” from 1 to 5.` };
        answers[q.id] = n;
        break;
      }
      case "YES_NO": {
        const s = String(v);
        if (s !== "Yes" && s !== "No") return { ok: false, error: `Answer “${q.label}” with yes or no.` };
        answers[q.id] = s;
        break;
      }
    }
  }
  return { ok: true, answers, decision: dec };
}

export interface QuestionSummary {
  question: Question;
  answered: number;
  /** Option -> number of people, for choice, yes/no and rating questions. */
  counts?: Record<string, number>;
  average?: number;
  texts?: string[];
}

export function summarize(questions: Question[], submissions: Answers[]): QuestionSummary[] {
  return questions.map((question) => {
    const values = submissions.map((a) => a[question.id]).filter((v) => v !== undefined);
    const base: QuestionSummary = { question, answered: values.length };
    if (question.type === "TEXT" || question.type === "LONG_TEXT") return { ...base, texts: values.map(String) };
    const keys = question.type === "RATING" ? ["1", "2", "3", "4", "5"] : question.type === "YES_NO" ? ["Yes", "No"] : question.options ?? [];
    const counts: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
    for (const v of values) for (const x of Array.isArray(v) ? v : [v]) counts[String(x)] = (counts[String(x)] ?? 0) + 1;
    if (question.type === "RATING") {
      const nums = values.map(Number);
      return { ...base, counts, average: nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 10) / 10 : undefined };
    }
    return { ...base, counts };
  });
}

/** One CSV cell, safe against spreadsheet formula injection. */
export function csvCell(v: unknown): string {
  let s = Array.isArray(v) ? v.join("; ") : v === undefined || v === null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
