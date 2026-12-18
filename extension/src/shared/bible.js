// Book names and explicit citations, resolved from the one canonical list in constants.js.
//
// Two jobs:
//   1. bookOf("1 John") / bookOf("First Corinthians") / bookOf("Rom") → the book, honouring the
//      leading number. "John" alone is the Gospel; "1 John" is the epistle (they are different books).
//   2. findScriptureReferences("…Romans 8:28…") → the citations a cue contains, in reading order,
//      spelled the way the speaker spelled them. The hybrid preset resolves those before the turn.
//
// Pure data + pure functions: the service worker, the page orchestrator and the Node tests all use it.
import { BIBLE_BOOKS } from "./constants.js";

const ORDINAL_WORDS = new Map([["first", 1], ["second", 2], ["third", 3], ["1st", 1], ["2nd", 2], ["3rd", 3]]);

/** Lower case, periods dropped, every run of other characters folded to one space. */
const normalizeName = (text) => String(text || "")
  .toLowerCase()
  .replace(/\./g, "")
  .replace(/[^a-z0-9]+/g, " ")
  .trim()
  .replace(/\s+/g, " ");

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A key never replaces a key of the same text (the first, unnumbered meaning wins). */
const BOOK_BY_KEY = new Map();
const addKey = (key, book) => {
  const normalized = normalizeName(key);
  if (normalized && !BOOK_BY_KEY.has(normalized)) BOOK_BY_KEY.set(normalized, book);
};

// Bare names first: "John" then means the Gospel, "Peter" the first epistle.
for (const book of BIBLE_BOOKS) {
  if (book.numbered) continue;
  addKey(book.en, book);
  addKey(book.code, book);
  for (const alias of book.aliases) addKey(alias, book);
}
// Numbered books are only reachable through their number: "1 John", "1Jn", "First John", "1 Jn".
for (const book of BIBLE_BOOKS) {
  if (!book.numbered) continue;
  addKey(book.en, book); // "1 John"
  addKey(book.code, book); // "1Jn"
  for (const alias of book.aliases) addKey(`${book.numbered} ${alias}`, book); // "1 Jn"
  const bare = book.en.replace(/^[123]\s*/, "");
  for (const [word, number] of ORDINAL_WORDS) {
    if (number === book.numbered) addKey(`${word} ${bare}`, book); // "First Corinthians"
  }
  // Last resort for a bare alias no unnumbered book claimed ("Cor" → 1 Corinthians, "Thess" → 1 Thess).
  for (const alias of book.aliases) addKey(alias, book);
}

/** The book of a citation ("1 Corinthians", "Psalm", "Rom"), honouring its leading number. */
export function bookOf(name) {
  const cleaned = normalizeName(name);
  if (!cleaned) return null;
  const spaced = cleaned.replace(/^([1-3])([a-z])/, "$1 $2"); // "1john" → "1 john"
  return BOOK_BY_KEY.get(cleaned) || BOOK_BY_KEY.get(spaced) || null;
}

/** How a book is written back into a reference: "1 John", "Psalms", "Romans". */
const referenceName = (book) => book.en;

// Every name a speaker may use, longest first so "Song of Solomon" wins over "Song".
const ALIASES = (() => {
  const names = new Set();
  for (const book of BIBLE_BOOKS) {
    names.add(book.en);
    names.add(book.code);
    for (const alias of book.aliases) names.add(alias);
  }
  return [...names].filter(Boolean).sort((a, b) => b.length - a.length).map(escapeRegExp).join("|");
})();

// Optional "1 " / "First " prefix, a book name, then a mandatory chapter:verse.
const REFERENCE = new RegExp(
  "\\b(?:(?<number>[1-3])\\s*|(?<ordinal>first|second|third|1st|2nd|3rd)\\s+)?"
  + `(?<book>${ALIASES})\\.?\\s*(?<chapter>\\d{1,3})\\s*[:：]\\s*(?<verse>\\d{1,3})`,
  "gi",
);

/**
 * Explicit citations inside one caption. Returns [{ reference, book, chapter, verse }]; `reference`
 * is what the viewer said, normalised to "<book> <chapter>:<verse>" for the workspace lookup.
 */
export function findScriptureReferences(text) {
  const found = [];
  for (const hit of String(text || "").matchAll(REFERENCE)) {
    const groups = hit.groups || {};
    const name = groups.book;
    const number = groups.number ? Number(groups.number) : (groups.ordinal ? ORDINAL_WORDS.get(groups.ordinal.toLowerCase()) : 0);
    const book = number ? (bookOf(`${number} ${name}`) || bookOf(name)) : bookOf(name);
    if (!book) continue; // "Corinthians" alone without a number is not a resolvable citation
    if (number && book.numbered && book.numbered !== number) continue;
    const chapter = Number(groups.chapter);
    const verse = Number(groups.verse);
    if (chapter < 1 || chapter > book.chapters || verse < 1) continue;
    found.push({
      reference: `${referenceName(book)} ${chapter}:${verse}`,
      spoken: hit[0],
      book: book.code,
      chapter,
      verse,
      index: hit.index,
    });
  }
  return found;
}

/** The BIBLE_BOOKS entries that carry a leading number ("1 John", "2 Kings", …). */
export const numberedBooks = () => BIBLE_BOOKS.filter((book) => book.numbered);

/**
 * The citations of a batch, in order, at most `limit`, each once — the hybrid preset's hint slots.
 * `english` / `cnvs` stay empty: the background reads the verse from the workspace library.
 */
export function scriptureHintsFor(cues, limit = 5) {
  const hints = [];
  const seen = new Set();
  for (const cue of cues || []) {
    for (const hit of findScriptureReferences(cue && cue.rawText)) {
      const key = hit.reference.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      hints.push({ reference: hit.reference, english: "", cnvs: "" });
      if (hints.length >= limit) return hints;
    }
  }
  return hints;
}
