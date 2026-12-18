/**
 * A regex matching any of `words` as whole words, with Unicode-aware edges.
 *
 * `\b` in a non-Unicode regex counts only [A-Za-z0-9_] as word characters, so
 * `\bZoë\b` never matches "Zoë waves" — the ë is not a word character and
 * there is no boundary between it and the space. Names and words with accents
 * silently failed every check built that way: a recurring "Chloé" was dropped
 * from the pictures she was in.
 */
export function wholeWords(words: string[], flags = ''): RegExp {
  const alternation = words.map(escapeRegExp).join('|');
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternation})(?![\\p{L}\\p{N}_])`, `${flags.replace('u', '')}u`);
}

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
