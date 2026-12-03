// Khasrana chat filter (rashed, 2026-12-03): no links, no profanity in the
// in-game chat. Server-authoritative: the client runs the same check for
// instant feedback, but THIS module is the one that decides.
//
// chatBlocked(text) -> "link" | "word" | null
//
// Matching survives the usual evasions: separators between letters
// (spaces, dots, dashes, tatweel), repeated letters, Arabic letter
// variants (ة/ه, إ/ا, ى/ي), and Arabizi spellings.

"use strict";

// ---- normalisation -------------------------------------------------------
function normalizeArabic(s) {
  return s
    .replace(/[ً-ٰٟ]/g, "") // diacritics
    .replace(/ـ/g, "") // tatweel
    .replace(/[إأآ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي");
}
function collapseRepeats(s) {
  return s.replace(/(.)\1{2,}/g, "$1"); // 3+ same letter -> 1
}
function squash(s) {
  // remove every separator players use to split words
  return s.replace(/[\s.\-_~*•·,،/\\|()[\]{}<>:;"'!؟?@#^+=]+/g, "");
}

// ---- link detection ------------------------------------------------------
const LINK_RE = /(https?:\/\/|www\.|t\.me|wa\.me|discord\.gg|bit\.ly|tinyurl\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|[a-z0-9-]{2,}\.(com|net|org|io|me|gg|ly|tv|info|xyz|site|online|app|dev|co|eg|club|link|live|top|buzz|pro|fun)(\b|\/))/i;
function hasLink(raw) {
  const low = String(raw || "").toLowerCase();
  if (LINK_RE.test(low)) return true;
  const sq = squash(normalizeArabic(low));
  if (sq.includes("دوتكوم") || sq.includes("دوت نت") || sq.includes("دوت نت".replace(" ", ""))) return true;
  if (/[a-z0-9-]{2,}(dot|دوت)(com|net|كوم|نت)/.test(sq)) return true;
  return false;
}

// ---- word lists ----------------------------------------------------------
// ANYWHERE: distinctive enough to match as substrings of the squashed text.
const AR_ANYWHERE = [
  "شرموط", "شرميط", "قحب", "قواد", "معرص", "عرصا", "متناك", "منيوك", "منايك",
  "كسخت", "كسم", "طياز", "خوال", "خولات", "نياك", "انكح", "زبر",
  "ابنالكلب", "ابنالقحبه", "ابنالشرموطه", "ابنالعرص", "ابنالخول",
  "ابنالمتناكه", "ابنالوسخه", "ابنالحرام", "ابنالكحبه",
  "يلعن", "لعنه", "ملعون", // curses (يلعن ابوك / دينك …)
  "كسامك", "كسابوك", "طيزك", "طيزها",
];
// TOKEN: short words matched per-token (exact, collapsed, or word+known
// suffix) so innocent words like كسوف / زبدة are NOT blocked.
const AR_TOKEN = [
  "كس", "طيز", "زب", "نيك", "خول", "عرص", "احا", "أحا",
  "كلب", "حمار", "حيوان", "وسخ", "وسخه", "غبي", "عبيط", "اهبل", "متخلف",
  "زباله", "حقير", "سافل", "منحط", "قذر", "عاهر", "عاهره", "داعر", "فاجر",
];
const AR_SUFFIX = ["", "ك", "ه", "ها", "ي", "نا", "هم", "هن", "مك", "امك", "ابوك", "ابوكي", "امها", "ين", "ات", "ان", "ون", "وه", "تك", "ته"];

const LATIN_ANYWHERE = [
  "fuck", "motherfucker", "bitch", "whore", "slut", "cunt", "dickhead",
  "asshole", "bastard", "nigger", "nigga", "faggot", "porn", "pussy",
  "kosomak", "kosom", "sharmoota", "sharmouta", "sharmuta", "khawal",
];
const LATIN_TOKEN = [
  "fuck", "shit", "bitch", "dick", "cock", "pussy", "sex", "sexy", "anal",
  "kos", "teez", "a7a", "kosomak",
];

function arTokens(norm) {
  return norm.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function hasBadWord(raw) {
  const low = String(raw || "").toLowerCase();
  const norm = normalizeArabic(low);
  const sq = collapseRepeats(squash(norm));
  for (const w of AR_ANYWHERE) if (sq.includes(collapseRepeats(w))) return true;
  for (const w of LATIN_ANYWHERE) if (sq.includes(w)) return true;
  const toks = arTokens(norm);
  for (const t of toks) {
    const c = collapseRepeats(t);
    for (const w of AR_TOKEN) {
      const wn = normalizeArabic(w);
      if (c === wn) return true;
      if (c.startsWith(wn) && AR_SUFFIX.includes(c.slice(wn.length))) return true;
    }
    for (const w of LATIN_TOKEN) if (c === w) return true;
  }
  // squashed single-word messages made only of a token word (e.g. "كـس")
  for (const w of AR_TOKEN) if (sq === collapseRepeats(normalizeArabic(w))) return true;
  return false;
}

function chatBlocked(text) {
  const raw = String(text || "");
  if (hasLink(raw)) return "link";
  if (hasBadWord(raw)) return "word";
  return null;
}

module.exports = { chatBlocked, hasLink, hasBadWord };
