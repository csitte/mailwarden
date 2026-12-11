/**
 * Prompt-injection hardening for tool output. Mail content is attacker-supplied
 * text that flows straight into the model's context — two soft defenses apply:
 *
 * 1. Strip characters that can hide or reorder text for the model/UI:
 *    C1 controls, zero-width characters, BiDi overrides/isolates, and the two
 *    blocks used to smuggle whole ASCII payloads past a human reader (Unicode
 *    tag characters, variation selectors supplement). (C0 controls never survive
 *    JSON.stringify as raw bytes, so they need no handling here.)
 * 2. Defang chat-template turn tokens (`<|im_start|>`, `[INST]`) that a local
 *    model's tokenizer would read as a new system or user turn.
 * 3. Wrap every tool result in an `<untrusted-tool-output id="…">` fence, with a
 *    random id per call, so the model can tell quoted mail content from
 *    instructions. Any literal fence tag inside the content is neutralized
 *    first — otherwise a mail could close the fence early and smuggle text
 *    outside it.
 *
 * The rule for (1) is narrow on purpose: **only characters that render as
 * nothing** are removed, so stripping can never change what a human sees. That
 * is why VS15/VS16 (U+FE00-U+FE0F) stay — they carry no text of their own, but
 * they do decide whether a legitimate emoji renders as text or as an emoji.
 *
 * This is a soft signal, not a guarantee: a model can still be tricked by
 * fenced content. It raises the bar; it does not replace read-then-confirm.
 */

import { randomBytes } from "node:crypto";

const HIDDEN_CHARS = new RegExp(
  "[" +
    "\u00AD" + // soft hyphen
    "\u0080-\u009F" + // C1 controls
    "\u061C" + // Arabic letter mark (BiDi)
    "\u115F\u1160" + // Hangul choseong/jungseong filler
    "\u180E" + // Mongolian vowel separator
    "\u200B-\u200F" + // zero-width space/joiners, LRM/RLM
    "\u2028\u2029" + // line / paragraph separator
    "\u202A-\u202E" + // BiDi embed/override
    "\u2060-\u2064" + // word joiner + invisible operators
    "\u2066-\u2069" + // BiDi isolates
    "\u3164" + // Hangul filler
    "\uFEFF" + // BOM / zero-width no-break space
    "\uFFA0" + // halfwidth Hangul filler
    "\uFFF9-\uFFFB" + // interlinear annotation anchors
    "\u{E0000}-\u{E007F}" + // Unicode tag block — invisible ASCII smuggling
    "\u{E0100}-\u{E01EF}" + // variation selectors supplement
    "]",
  "gu",
);

/** Remove invisible/reordering characters an email could use to hide content. */
export function stripHiddenChars(s: string): string {
  return s.replace(HIDDEN_CHARS, "");
}

/**
 * Chat-template turn and role boundaries of the common open-weight model families, as text a mail
 * can contain. Through a hosted API such text stays text; through a local stack whose tokenizer
 * parses special tokens out of plain input (the Hugging Face default), `<|im_start|>system` inside
 * a mail body opens a real system turn. Covered, as families rather than a fixed list where the
 * family has one shape:
 *
 * - `<|…|>`: ChatML (`<|im_start|>`), Llama 3 (`<|start_header_id|>`, `<|eot_id|>`, reserved
 *   tokens), gpt-oss harmony (`<|start|>`, `<|channel|>`, `<|message|>`), Phi (`<|user|>`, `<|end|>`);
 * - `<｜…｜>` with full-width bars: DeepSeek (`<｜User｜>`, `<｜begin▁of▁sentence｜>`);
 * - Gemma's `<start_of_turn>` and `<end_of_turn>`;
 * - Mistral's bracketed control tokens (`[INST]`, `[SYSTEM_PROMPT]`, `[TOOL_RESULTS]`, …), named
 *   one by one because a bracketed capital word is also an ordinary subject tag (`[SPAM]`).
 *
 * Not covered: tokens that are no turn boundary (Qwen's `<tool_call>`), Llama 2's `<<SYS>>` (plain
 * text to its tokenizer), and `<s>`/`</s>`, which HTML mail is full of.
 *
 * Defanged, not removed: the opening `<` or `[` becomes its HTML entity, which a reader still reads
 * and no tokenizer matches. Idempotent, since the defanged form no longer starts with `<` or `[`.
 */
const TURN_TOKEN = new RegExp(
  "<(?=\\|[A-Za-z0-9_]{1,64}\\|>)" +
    "|<(?=\uFF5C[^\\s<>\uFF5C]{1,64}\uFF5C>)" +
    "|<(?=(?:start|end)_of_turn>)" +
    "|\\[(?=/?(?:INST|SYSTEM_PROMPT|AVAILABLE_TOOLS|TOOL_RESULTS|TOOL_CALLS|TOOL_CONTENT|THINK)\\])",
  "g",
);

/** `s` with every chat-template turn token defanged — see `TURN_TOKEN`. */
export function defangTurnTokens(s: string): string {
  return s.replace(TURN_TOKEN, (c) => (c === "<" ? "&lt;" : "&#91;"));
}

/**
 * The inverse of `defangTurnTokens`, for a name a write tool takes back from the model.
 *
 * A label named `[INST]` is listed as `&#91;INST]`, and a model passes back the name it was shown:
 * resolved as given, it would miss the label and create a second one beside it (review
 * grok-mailwarden MW01, 11 Dec 2026). Only an entity that `defangTurnTokens` would have written
 * there is restored — one followed by a covered token — so an ordinary `&lt;` in a name stays as
 * typed. Gmail is not model context, and the name is defanged again on its way back out.
 */
export function restoreTurnTokens(s: string): string {
  return s.replace(/&lt;|&#91;/g, (entity: string, at: number) => {
    const raw = entity === "&lt;" ? "<" : "[";
    // 80 covers the longest token (a 64-character name between two bars and its brackets).
    const ahead = s.slice(at + entity.length, at + entity.length + 80);
    return defangTurnTokens(raw + ahead).startsWith(entity) ? raw : entity;
  });
}

/**
 * Deep-sanitize a structured tool result: hidden characters stripped, turn tokens defanged.
 *
 * `structuredContent` is the machine-readable half of every result and never
 * passes through the text fence, so without this the sanitizer would cover only
 * one of the two copies a client receives — and a client that declares support
 * for `outputSchema` reads the structured one by preference.
 *
 * Values only: no output schema uses attacker-supplied object keys (there is no
 * `z.record` in the tool layer), so keys are server-owned and left untouched.
 */
export function sanitizeStructured<T>(value: T): T {
  return mapStrings(value, (s) => defangTurnTokens(stripHiddenChars(s)));
}

/**
 * Hidden characters stripped from every string value, turn tokens left as written: for a copy
 * that goes to disk rather than into a model's context (`export_thread`, review MW03).
 */
export function stripHiddenStructured<T>(value: T): T {
  return mapStrings(value, stripHiddenChars);
}

function mapStrings<T>(value: T, f: (s: string) => string): T {
  if (typeof value === "string") return f(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, f);
    return out as T;
  }
  return value;
}

const FENCE_TAG = "untrusted-tool-output";
const FENCE_BREAKOUT = new RegExp(`<(/?)(${FENCE_TAG})`, "gi");

/** A fresh fence id: 64 random bits, so content written before the call cannot carry it. */
export const newFenceId = (): string => randomBytes(8).toString("hex");

/**
 * Wrap tool output in an untrusted-content fence that opens and closes with the same random id,
 * `<untrusted-tool-output id="…">` … `</untrusted-tool-output id="…">`.
 *
 * Two defenses against closing it from inside. A literal `<untrusted-tool-output` or
 * `</untrusted-tool-output` in the content is defanged (`<` → `&lt;`); that catches the exact
 * spelling only, while a model also reads `< /untrusted-tool-output>` or an underscore variant as a
 * closing tag. The id covers those: the mail was written before the call, so no variant of the
 * closing tag inside it can carry the id the real one has.
 */
export function fenceOutput(s: string, id: string = newFenceId()): string {
  const safe = defangTurnTokens(stripHiddenChars(s)).replace(FENCE_BREAKOUT, "&lt;$1$2");
  return `<${FENCE_TAG} id="${id}">\n${safe}\n</${FENCE_TAG} id="${id}">`;
}

/**
 * `s` cut to at most `max` characters with an ellipsis, never inside a surrogate pair: a cut in
 * the middle of an emoji leaves half of it, which is not valid text (review grok-mailwarden, 26 Oct).
 */
export function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 1;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end) + "\u2026";
}
