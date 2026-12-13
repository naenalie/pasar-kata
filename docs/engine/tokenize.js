// Turns a visitor's sentence into the list of words ("orders") it buys.
// Pure and dependency-free: the server and the in-browser simulation share it.

export const LIMITS = Object.freeze({
  maxChars: 280,
  maxWords: 30,
  minWordLength: 2,
  maxWordLength: 24,
});

// Very common words trade as "blue chips": they move, but slowly.
export const BLUE_CHIPS = new Set(`
yang dan di ke dari ini itu aku kamu saya dia kita kami mereka dengan untuk pada ada tidak
ga gak nggak enggak juga akan sudah udah lagi bisa mau jadi kalau kalo karena atau tapi
tetapi sama aja saja apa siapa mana kapan kenapa bagaimana gimana nya pun lah kok sih dong
deh ya yg dgn utk tdk sdh the a an is are to of and in on it i you we he she they be was
`.trim().split(/\s+/));

// Words the exchange refuses to list. Kept short on purpose: it blocks the
// obvious insults and slurs, it is not a full moderation system.
const BLOCKED = new Set(`
kontol memek ngentot entot jancok jancuk bangsat bajingan pantek pepek titit
fuck fucking shit bitch cunt nigger nigga faggot retard
`.trim().split(/\s+/));

export class ValidationError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Normalises one raw token. Returns '' when it is not a tradeable word. */
export function normaliseWord(raw) {
  let w = String(raw).normalize('NFKC').toLowerCase();
  w = w.replace(/^[-']+|[-']+$/g, '');
  if (w.length < LIMITS.minWordLength || w.length > LIMITS.maxWordLength) return '';
  if (!/^[a-zà-ÿ]+(?:[-'][a-zà-ÿ]+)*$/.test(w)) return '';
  return w;
}

/**
 * Validates a sentence and splits it into unique tradeable words.
 * Returns { words, blocked } in first-seen order.
 */
export function tokenize(text) {
  if (typeof text !== 'string') {
    throw new ValidationError('teks_wajib', 'Kalimat harus berupa teks.');
  }
  const trimmed = text.trim();
  if (!trimmed) throw new ValidationError('teks_kosong', 'Tulis satu kalimat dulu.');
  if ([...trimmed].length > LIMITS.maxChars) {
    throw new ValidationError('teks_kepanjangan', `Maksimal ${LIMITS.maxChars} karakter.`);
  }
  // Links and mentions are not words; drop them before splitting.
  const cleaned = trimmed
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/[@#]\S+/g, ' ');
  const raw = cleaned.split(/[^\p{L}\-']+/u).filter(Boolean);
  if (raw.length > LIMITS.maxWords * 2) {
    throw new ValidationError('kata_kebanyakan', `Maksimal ${LIMITS.maxWords} kata per kalimat.`);
  }
  const seen = new Set();
  const words = [];
  const blocked = [];
  for (const token of raw) {
    const w = normaliseWord(token);
    if (!w || seen.has(w)) continue;
    seen.add(w);
    if (BLOCKED.has(w)) { blocked.push(w); continue; }
    words.push(w);
  }
  if (words.length > LIMITS.maxWords) {
    throw new ValidationError('kata_kebanyakan', `Maksimal ${LIMITS.maxWords} kata per kalimat.`);
  }
  if (!words.length) {
    throw new ValidationError('tanpa_kata', 'Belum ada kata yang bisa diperdagangkan di kalimat itu.');
  }
  return { words, blocked };
}

/** The sentence as shown publicly: links and handles removed, blocked words masked. */
export function displayText(text) {
  return String(text).trim()
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/[@#]\S+/g, ' ')
    .replace(/[\p{L}\-']+/gu, (tok) => (BLOCKED.has(normaliseWord(tok)) ? '•••' : tok))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LIMITS.maxChars);
}

/** Random receipt code, e.g. "K7QM-2XPA". Works in Node and browsers. */
export function receiptCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  const s = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export const isBlueChip = (w) => BLUE_CHIPS.has(w);
export const ticker = (w) => w.toUpperCase();
