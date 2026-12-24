import { repairBookkeeping, repairShotVariety, type RepairContext } from './repair';
import { wholeWords } from './words';
import {
  EXPLICIT_PEOPLE_PATTERN,
  PROMPT_LIMITS,
  WORLD_TITLE_MAX_WORDS,
  type ChapterResponse,
  type NamedEntity,
} from './types';

/**
 * Style belongs to the styleBible, so a stray style token in an imagePrompt is
 * a token to remove — not 690 neurons to throw away. Normalisation never
 * rejects a chapter. See docs/SCHEMA.md § Normalisation.
 */
const BANNED_STYLE_PATTERNS: RegExp[] = [
  /\bphotorealistic\b/gi,
  /\bphotographs?\b/gi,
  /\bphotos?\b/gi,
  /\b3d\s+render(?:ing|ed)?\b/gi,
  /\boctane\b/gi,
  /\boil\s+painting\b/gi,
  /\banime\b/gi,
  /\bin\s+the\s+style\s+of\b/gi,
];

export interface NormaliseReport {
  /** Per page, the style tokens removed. A rising rate means the phase-1 prompt needs tightening. */
  strippedTokens: { pageIndex: number; tokens: string[] }[];
  appliedTitleFallback: boolean;
  /** Pages whose close-up of somebody was pulled back to a medium shot. */
  widenedShots: number[];
  /** Recurring people named in a page's text and attached to its picture. */
  attachedPeople: { pageIndex: number; name: string }[];
  /** Person references removed because the scene shows nobody but the hero. */
  droppedPeople: { pageIndex: number; name: string }[];
  /** Bookkeeping put right without asking the model. See lib/repair.ts. */
  repairs: string[];
}

/**
 * Flux mangles hands, and a close-up of somebody doing something makes the
 * hands the picture: a letter pushed through a slot, a bicycle chain, a stamp
 * pressed down — the plates that came back tangled were close-ups of exactly
 * this, and the scene rarely says "hand" ("the girl reaches forward to push a
 * cream envelope into the slot"). The prompt forbids it and was ignored. So a
 * close-up or detail shot with anyone in it becomes a medium shot, where hands
 * are small and whole bodies carry the moment; tight shots stay for objects
 * alone. Faces lose nothing — they are never described.
 */
const HANDS_PATTERN = /\b(?:hands?|fingers?|fingertips?|fists?|palms?|knuckles?|thumbs?)\b/i;
const ANYONE_PATTERN =
  /\b(?:she|her|he|him|they|person|someone|somebody|child|children|kid|baby|toddler|girl|boy|woman|man|lady)\b/i;
const TIGHT_SHOTS = new Set(['close-up', 'detail']);

/**
 * A scene that shows somebody besides the hero, who is always "the girl" /
 * "the boy": a person introduced with an article, number or possessive — "a
 * woman opens the door", "her little sister", "two old men".
 */
const ROLE_NOUNS =
  'officials?|clerks?|teachers?|bakers?|doctors?|nurses?|shopkeepers?|workers?|guards?|officers?|librarians?|keepers?|farmers?|vendors?|sellers?|drivers?|captains?|mayors?|queens?|kings?|strangers?|visitors?|guests?|neighbou?rs?|friends?|cousins?|aunts?|uncles?|grandmothers?|grandfathers?|grandmas?|grandpas?|crowds?|customers?|helpers?|elders?|leaders?|judges?|postwom[ae]n|fisherwom[ae]n';
const OTHER_PERSON_PATTERN = new RegExp(
  [
    // "a woman", "her little sister", "two old men" — never "the girl", which is the hero
    `\\b(?:a|an|another|two|three|four|several|her|his|their|the other)\\s+(?:[\\p{L}-]+\\s+){0,2}(?:wom[ae]n|girls?|boys?|m[ae]n|child(?:ren)?|kids?|bab(?:y|ies)|toddlers?|sisters?|brothers?|mothers?|fathers?|lad(?:y|ies)|teenagers?|persons?|people|figures?|daughters?|sons?|${ROLE_NOUNS})\\b`,
    // "the clerk", "the welcoming official" — a role is somebody else
    `\\bthe\\s+(?:[\\p{L}-]+\\s+){0,2}(?:${ROLE_NOUNS})\\b`,
    '\\b(?:someone|somebody|everyone|together|side by side)\\b',
  ].join('|'),
  'iu',
);

type Build = { female: boolean; adult: boolean };

/** Who a costume description draws, from its opening noun: "A girl of five", "a woman of about forty". */
function buildOf(description: string): Build | undefined {
  const noun = /\b(girl|boy|woman|lady|man|gentleman)\b/i.exec(description)?.[1].toLowerCase();
  if (!noun) return undefined;
  return { female: /^(?:girl|woman|lady)$/.test(noun), adult: !/^(?:girl|boy)$/.test(noun) };
}

const THE_PERSON_PATTERN =
  /\bthe\s+(?:[\p{L}-]+\s+){0,2}?(girl|boy|woman|lady|man|gentleman|child|kid|sister|brother|daughter|son|mother|mum|mom|father|dad|grandmother|grandma|grandfather|grandpa|aunt|uncle)(?![\p{L}])/giu;
const FEMALE_NOUN = /^(?:girl|woman|lady|sister|daughter|mother|mum|mom|grandmother|grandma|aunt)$/;
const EITHER_NOUN = /^(?:child|kid)$/;
const CHILD_NOUN = /^(?:girl|boy|child|kid)$/;
const ANY_AGE_NOUN = /^(?:sister|brother|daughter|son)$/;

/**
 * "The woman", "the little sister": this person, or the hero? Scenes call the
 * hero "the boy", so "the …" was once never taken for anybody else — and a
 * live book (2026-12-25) lost the sister from three pictures and the mother
 * from two, with the hero drawn doing what they were doing. It is this person
 * when the noun fits their description and cannot mean the hero. A noun that
 * fits both ("the girl", two girls) proves nothing.
 */
function sceneSaysThe(person: NamedEntity, hero: ChapterResponse['hero'], scene: string): boolean {
  const them = buildOf(person.visualDescription);
  const lead = buildOf(hero.look);
  if (!them || !lead) return false;
  for (const match of scene.matchAll(THE_PERSON_PATTERN)) {
    const noun = match[1].toLowerCase();
    const fits = (who: Build) =>
      (EITHER_NOUN.test(noun) || who.female === FEMALE_NOUN.test(noun)) &&
      (ANY_AGE_NOUN.test(noun) || who.adult !== CHILD_NOUN.test(noun));
    // A child hero is "the girl", never "the little sister" — unless the
    // story's own name for them says so.
    const sibling = /^(?:sister|brother)$/.test(noun) && !wholeWords([noun, `${noun}s`], 'i').test(hero.role);
    if (fits(them) && (sibling || !fits(lead))) return true;
  }
  return false;
}

function hasSomebody(page: ChapterResponse['pages'][number], scene: string): boolean {
  return (
    page.heroInScene === true ||
    HANDS_PATTERN.test(scene) ||
    ANYONE_PATTERN.test(scene) ||
    EXPLICIT_PEOPLE_PATTERN.test(scene)
  );
}

export interface NormaliseResult {
  chapter: ChapterResponse;
  report: NormaliseReport;
}

function stripStyleVocabulary(prompt: string): { cleaned: string; tokens: string[] } {
  const tokens: string[] = [];
  let cleaned = prompt;

  for (const pattern of BANNED_STYLE_PATTERNS) {
    cleaned = cleaned.replace(pattern, (match) => {
      tokens.push(match);
      return '';
    });
  }

  // Removing a token mid-sentence leaves doubled spaces and orphaned commas.
  cleaned = cleaned
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;])/g, '$1')
    .replace(/([,;])\s*(?=[,.;])/g, '')
    .replace(/^[\s,;.]+|[\s,;]+$/g, '')
    .trim();

  return { cleaned, tokens };
}

function truncateToWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  return words.length <= maxWords ? text.trim() : words.slice(0, maxWords).join(' ');
}

export function normaliseChapter(
  raw: ChapterResponse,
  interpretedRule: string,
  context: RepairContext = {},
): NormaliseResult {
  const { chapter, repairs } = repairBookkeeping(raw, context);
  const strippedTokens: NormaliseReport['strippedTokens'] = [];
  const widenedShots: number[] = [];

  const attachedPeople: NormaliseReport['attachedPeople'] = [];
  const people = chapter.worldCanon.namedEntities.filter(
    (e) => e.type === 'person' && e.name.trim().toLowerCase() !== chapter.hero.role.trim().toLowerCase(),
  );

  const droppedPeople: NormaliseReport['droppedPeople'] = [];

  const widened = chapter.pages.map((page) => {
    const { cleaned, tokens } = stripStyleVocabulary(page.imagePrompt);
    if (tokens.length > 0) strippedTokens.push({ pageIndex: page.index, tokens });
    const handsUp = TIGHT_SHOTS.has(page.shotType) && hasSomebody(page, cleaned);
    if (handsUp) widenedShots.push(page.index);

    // A recurring person's description goes into the picture only when the
    // scene shows somebody besides the hero. "Mia was gone, like everyone else
    // who reached ten" named her on a page whose scene was "the boy stands
    // alone on a hill" — splicing her description in would draw her there.
    const present = (person: NamedEntity) =>
      wholeWords([person.name.trim()], 'i').test(cleaned) ||
      (page.heroInScene
        ? OTHER_PERSON_PATTERN.test(cleaned) || sceneSaysThe(person, chapter.hero, cleaned)
        : hasSomebody(page, cleaned));
    const kept = page.entityRefs.filter((name) => {
      const person = people.find((p) => p.name === name);
      if (!person || present(person)) return true;
      droppedPeople.push({ pageIndex: page.index, name });
      return false;
    });
    const entityRefs = attachNamedPeople(
      { ...page, entityRefs: kept },
      people.filter(present),
      (name) => attachedPeople.push({ pageIndex: page.index, name }),
    );
    return { ...page, imagePrompt: cleaned, entityRefs, ...(handsUp ? { shotType: 'medium' as const } : {}) };
  });

  const pages = repairShotVariety(widened, (what) => repairs.push(what));

  let worldTitle = chapter.worldTitle?.trim();
  let appliedTitleFallback = false;
  if (chapter.worldTitle !== undefined && !worldTitle) {
    worldTitle = truncateToWords(interpretedRule, WORLD_TITLE_MAX_WORDS);
    appliedTitleFallback = true;
  }

  return {
    chapter: { ...chapter, pages, ...(worldTitle ? { worldTitle } : {}) },
    report: { strippedTokens, appliedTitleFallback, widenedShots, attachedPeople, droppedPeople, repairs },
  };
}

/**
 * A recurring person the page text names is in the picture, so their
 * description goes with it. Left to the model, "Are you Mara?" was drawn with
 * "a woman wearing a flour-dusted apron" and no reference — brown hair in a
 * bun on the page where she is introduced, red hair on every page after.
 * People come first in entityRefs; a place gives way to make room.
 */
function attachNamedPeople(
  page: ChapterResponse['pages'][number],
  people: NamedEntity[],
  onAttach: (name: string) => void,
): string[] {
  let refs = [...page.entityRefs];
  for (const person of people) {
    if (refs.includes(person.name)) continue;
    // Proper names only. A role is mentioned far more often than it is
    // present: "Beth had written her own mother's name" put the hero's mother
    // in a picture she was not in.
    const name = person.name.trim();
    if (!PROPER_NAME.test(name) || ROLE_WORDS.test(name)) continue;
    if (!wholeWords([name]).test(page.text)) continue;
    const isPerson = (name: string) => people.some((p) => p.name === name);
    const peopleRefs = refs.filter(isPerson);
    if (peopleRefs.length >= PROMPT_LIMITS.entityRefsPerPage) continue;
    refs = [...peopleRefs, person.name, ...refs.filter((name) => !isPerson(name))].slice(
      0,
      PROMPT_LIMITS.entityRefsPerPage,
    );
    onAttach(person.name);
  }
  return refs;
}

/** "Mara", "Old Tam" — capitalised, and not a "the …" role. */
const PROPER_NAME = /^(?!the\s)\p{Lu}[\p{L}'’-]*(?:\s\p{Lu}[\p{L}'’-]*)*$/u;
const ROLE_WORDS =
  /\b(?:mother|mum|mom|mama|father|dad|papa|grandmother|grandma|granny|nan|grandfather|grandpa|aunt|auntie|uncle|sister|brother|baby|teacher|doctor|nurse|baker|clerk|captain|mayor|queen|king)\b/i;

