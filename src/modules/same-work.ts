/**
 * Whether two references are the same work, by the rule of the server
 * (`same_work.py`), which decides so when a reference is sent to it. To take two
 * works for one is worse than to keep one twice: one of them would be lost. So
 * nothing that is known of both may differ, and a title that fits many works
 * needs something else that agrees.
 */
import {
  normalizeDoi,
  readDetails,
  shortOpenAlexId,
  splitName,
  storedTitle,
  tidyName,
} from "./field-mapper";
import type { MisciteItem } from "./miscite-api";

// ── Words ────────────────────────────────────────────────────────────

/** Letters that Unicode does not take apart into a plain one and its accent. */
const PLAIN_LETTERS: Record<string, string> = {
  ß: "ss",
  ς: "σ",
  ø: "o",
  ł: "l",
  đ: "d",
  ð: "d",
  ı: "i",
  æ: "ae",
  œ: "oe",
  þ: "th",
};
/** How people write letters that their keyboard does not have. */
const TRANSCRIBED: Record<string, string> = {
  ä: "ae",
  ö: "oe",
  ü: "ue",
  ø: "oe",
  å: "aa",
  đ: "dj",
  Ä: "Ae",
  Ö: "Oe",
  Ü: "Ue",
  Ø: "Oe",
  Å: "Aa",
  Đ: "Dj",
};
/**
 * A vowel sign or tone mark of an Indian or Southeast Asian script, or a voicing
 * mark of Japanese: it makes another word. Other marks may be missing, like the
 * accents in Latin and Greek and the vowels in Arabic and Hebrew.
 */
const MARK =
  "(?=[\\u0900-\\u1aaf\\ua800-\\uabff]|[\\u1b00-\\u1cff]|[\\u3099\\u309a])" +
  "[\\p{Mc}\\p{Mn}]";
/** The other marks, and characters that only tell how to break or join. */
const SILENT = new RegExp(`(?!${MARK})[\\p{M}\\p{Cf}]`, "gu");
/** Chinese and Japanese put no spaces between words. */
const UNSPACED = "\\u3005-\\u3007\\u3041-\\u30fa\\u30fc-\\u30ff\\u3400-\\u9fff";
const LETTER = `(?![${UNSPACED}])[\\p{L}\\p{N}]`;
const WORD = `(?:${LETTER})+(?:(?:${MARK})+(?:${LETTER})*)*`;
/** What JavaScript's own \b is for English only: the start or end of a word. */
const EDGE =
  "(?:(?<![\\p{L}\\p{N}_])(?=[\\p{L}\\p{N}_])|(?<=[\\p{L}\\p{N}_])(?![\\p{L}\\p{N}_]))";
/** In titles, each Chinese character counts as one word. "C++" is not "C". */
const TITLE_WORDS = new RegExp(
  `${EDGE}(?:c\\+\\+|[cf]#)|[${UNSPACED}](?:${MARK})?|${WORD}`,
  "gu",
);
const NAME_WORDS = new RegExp(`[${UNSPACED}]+|${WORD}`, "gu");
const SMALL_WORDS = ["a", "an", "and", "for", "in", "of", "on", "the"];

/** Text without case and accents. */
function fold(text: string): string {
  return text
    .normalize("NFKD")
    .replace(SILENT, "")
    .toLowerCase()
    .replace(/[ßςøłđðıæœþ]/g, (letter) => PLAIN_LETTERS[letter]);
}

const readNameWords = (text: string): string[] =>
  fold(text).match(NAME_WORDS) ?? [];

const readWords = (text: string): string[] =>
  fold(text).replace(/&/g, " and ").match(TITLE_WORDS) ?? [];

/** Those in "12", "Vol. 12", "12-13" or "S12"; else the words: "Winter". */
const readNumbers = (text = ""): string[] =>
  Array.from(
    new Set(
      (fold(text).match(/\p{Nd}+/gu) ?? readNameWords(text))
        .map((number) => number.replace(/^0+/, ""))
        .filter(Boolean),
    ),
  ).sort();

const isAscii = (text: string): boolean => /^\p{ASCII}*$/u.test(text);

const isWithin = (some: string[], all: string[]): boolean =>
  some.every((word) => all.includes(word));

const byLength = (one: string, other: string): number =>
  one.length - other.length;

/** Two ways to write a word: British and American, one and several, in short. */
const SPELLINGS = (
  [
    [`${EDGE}dept${EDGE}`, "department"],
    [`${EDGE}e ?u${EDGE}`, "european union"],
    [`${EDGE}u ?k${EDGE}`, "united kingdom"],
    [`${EDGE}u ?n${EDGE}`, "united nations"],
    [`${EDGE}u ?s${EDGE}`, "united states"],
    // organisation, labour, centre, programme, defence
    [`(?<=[a-z]{2}i)s(?=(?:e[drs]?|ers|ing|ations?|ational)${EDGE})`, "z"],
    [`(?<=[a-z]{2}o)u(?=r(?:s|al|ed|ers?|hoods?|ing)?${EDGE})`, ""],
    [`(?<=[a-z]t)re(?=s?${EDGE})`, "er"],
    [`(?<=[a-z]{2}m)me(?=s?${EDGE})`, ""],
    [`(?<=en)c(?=es?${EDGE})`, "s"],
    [`(?<=[a-z]{4})s${EDGE}`, ""],
  ] as const
).map(([pattern, plain]) => [new RegExp(pattern, "gu"), plain] as const);

const spellAlike = (words: string): string[] =>
  SPELLINGS.reduce((text, [form, plain]) => text.replace(form, plain), words)
    .split(" ")
    .filter(Boolean);

/**
 * Whether "j appl psychol" or "jap" is short for `long`: its letters come from
 * the words of `long`, in order, first letters first.
 */
function isShortFor(
  short: string,
  long: string,
  takesEveryWord = false,
): boolean {
  const letters = short.replace(/ /g, "");
  if (letters.length > 80) return false;
  // How many letters are found after each word
  let found = new Set([0]);
  for (const word of long.split(" ")) {
    const before = Array.from(found);
    if (takesEveryWord && !SMALL_WORDS.includes(word)) found = new Set();
    for (let count of before) {
      if (letters[count] !== word[0]) continue;
      for (const letter of word) {
        if (letters[count] === letter) found.add(++count);
      }
    }
  }
  return found.has(letters.length);
}

/** The share of two texts that is the same, as Python's `difflib` counts it. */
function similarity(one: string, other: string): number {
  const countSame = (a: string, b: string): number => {
    let [size, startA, startB] = [0, 0, 0];
    let previous: number[] = [];
    for (let i = 0; i < a.length; i++) {
      const lengths: number[] = [];
      for (let j = 0; j < b.length; j++) {
        if (a[i] !== b[j]) continue;
        const length = (previous[j - 1] ?? 0) + 1;
        lengths[j] = length;
        if (length > size) {
          [size, startA, startB] = [length, i + 1 - length, j + 1 - length];
        }
      }
      previous = lengths;
    }
    return size === 0
      ? 0
      : countSame(a.slice(0, startA), b.slice(0, startB)) +
          size +
          countSame(a.slice(startA + size), b.slice(startB + size));
  };
  return (2 * countSame(one, other)) / (one.length + other.length);
}

// ── Authors ──────────────────────────────────────────────────────────

/** The words that make a name another one, not a longer form of the same. */
const NAME_ANOTHER_PLACE =
  "american democratic east eastern equatorial new north northern south southern west western".split(
    " ",
  );
/** "The World Bank Group" is the World Bank, but "South Sudan" is not Sudan. */
const ADD_NOTHING = [...SMALL_WORDS, "group", "inc", "llc", "ltd"];
const withoutApostrophes = (name: string): string =>
  name.replace(/['`\u00b4\u02bc\u2018\u2019]/g, "");

/** Words of the given and the family name; an organisation has only the latter. */
function readAuthor(name: string): [given: string[], family: string[]] {
  const { given, family } = splitName(withoutApostrophes(name));
  return [readNameWords(given), readNameWords(family)];
}

/**
 * Whether two names, written "Bo van der Berg" or "Berg, B.", are those of one
 * person or organisation. Null when they do not tell.
 */
function isSameName(one: string, other: string): boolean | null {
  const [[given, family], [otherGiven, otherFamily]] = [
    readAuthor(one),
    readAuthor(other),
  ];
  const words = [...given, ...family];
  const otherWords = [...otherGiven, ...otherFamily];
  if (words.length === 0 || otherWords.length === 0) return null;
  if (
    words.join("") === otherWords.join("") ||
    [...words].sort().join(" ") === [...otherWords].sort().join(" ")
  ) {
    return true;
  }
  if (given.length === 0 && otherGiven.length === 0) {
    return isSameOrganisation(one, other);
  }
  // A single letter is an initial
  const [full, otherFull] = [words, otherWords].map((all) =>
    all.filter((word) => word.length > 1),
  );
  const isContained =
    full.length > 0 &&
    otherFull.length > 0 &&
    (isWithin(full, otherFull) || isWithin(otherFull, full));
  if (given.length === 0 || otherGiven.length === 0) {
    // A report may name the people who wrote it, or only the organisation
    return isContained || null;
  }
  if (
    isContained ||
    otherFamily.includes(family[family.length - 1]) ||
    family.includes(otherFamily[otherFamily.length - 1])
  ) {
    // "Jiwon Kim" and "Minseo Kim" are two people, but "Bob Putnam" and
    // "Robert Putnam" may be one
    const [short, long] = [given[0], otherGiven[0]].sort(byLength);
    return long.startsWith(short) || null;
  }
  // "王伟" and "Wang Wei" may be one person
  return isAscii(words.join("")) === isAscii(otherWords.join(""))
    ? false
    : null;
}

/**
 * Null when one may be a part or another name of the other: "House of Commons
 * Library", "IBRD".
 */
function isSameOrganisation(one: string, other: string): boolean | null {
  const [name, otherName] = [one, other].map((written) =>
    readWords(
      withoutApostrophes(written).replace(
        /(?<=[\p{L}\p{N}_])[-\u2010\u2011](?=[\p{L}\p{N}_])/gu,
        "",
      ),
    ).join(" "),
  );
  const [words, otherWords] = [name, otherName].map((text) =>
    spellAlike(text).filter((word) => !ADD_NOTHING.includes(word)),
  );
  if (words.join("") === otherWords.join("")) return true;
  const [isAcronym, isOtherAcronym] = [one, other].map(
    (written) =>
      written.length <= 12 &&
      written === written.toUpperCase() &&
      written !== written.toLowerCase(),
  );
  if (isAcronym !== isOtherAcronym) {
    const [short, long] = isAcronym ? [name, otherName] : [otherName, name];
    return isShortFor(short, long, true) || null;
  }
  if (isAscii(name) !== isAscii(otherName)) return null; // "世界银行"
  const writtenShort = Array.from(
    fold(`${one} ${other}`).matchAll(/([\p{L}\p{N}_]+)\./gu),
    ([, word]) => word,
  );
  const [extra, otherExtra] = [
    words.filter((word) => !otherWords.includes(word)),
    otherWords.filter((word) => !words.includes(word)),
  ];
  if (!isWithin(extra, writtenShort) && !isWithin(otherExtra, writtenShort)) {
    return false;
  }
  return [...extra, ...otherExtra].some((word) =>
    NAME_ANOTHER_PLACE.includes(word),
  )
    ? false
    : null;
}

/** The same for "Müller", which some write "Mueller". */
function isSameAuthor(one = "", other = ""): boolean | null {
  const spellings = (name: string): string[] => {
    const composed = name.normalize("NFC");
    return [
      composed,
      composed.replace(/[äöüøåđÄÖÜØÅĐ]/g, (letter) => TRANSCRIBED[letter]),
    ];
  };
  const answers = spellings(one).flatMap((name) =>
    spellings(other).map((otherName) => isSameName(name, otherName)),
  );
  return answers.includes(true) || (answers.includes(null) ? null : false);
}

// ── Works ────────────────────────────────────────────────────────────

/** Shorter titles fit several works a year ("Editorial", "Annual report"). */
const TELLING_TITLE_WORDS = 6;
const PREPRINT_DOI =
  /^10\.(?:(?:2139|3386|20944|21203|26434|31219|31234|31235|48550)\/|1101\/\d)/;
const PREPRINT_SOURCE = new RegExp(
  `${EDGE}(?:[\\p{L}\\p{N}_]*rxiv|mpra|osf|preprints?|repec|research square` +
    `|social science research network|ssrn|(?:discussion|working) papers?)${EDGE}`,
  "u",
);
/** "Oxford University Press eBooks" does not name the book of a chapter. */
const NOT_THE_SOURCE = new RegExp(
  `${EDGE}(?:discussion|working) papers?${EDGE}|${EDGE}series${EDGE}|^.* ebooks$`,
  "gu",
);
/** Given as the journal of an article: the repository, or the publisher. */
const NOT_A_JOURNAL = new RegExp(
  `${EDGE}(?:archives?|cent(?:er|re)|college|commons|doaj|econstor|elsevier` +
    "|figshare|hal|institut[\\p{L}\\p{N}_]*|jstor|library|press|proquest" +
    "|publi(?:cations|sh[\\p{L}\\p{N}_]*)|pubmed|repositor[\\p{L}\\p{N}_]*" +
    "|research online|sage|school|springer|universi[\\p{L}\\p{N}_]*|wiley" +
    `|zenodo)${EDGE}`,
  "u",
);
/** The server's names for the kinds of work, by those that Zotero has. */
const KINDS: Record<string, string> = {
  journalarticle: "article",
  magazinearticle: "article",
  newspaperarticle: "article",
  monograph: "book",
  bookchapter: "book-chapter",
  booksection: "book-chapter",
  chapter: "book-chapter",
  referenceentry: "reference-entry",
  encyclopediaarticle: "reference-entry",
  dictionaryentry: "reference-entry",
  conferencepaper: "conference-paper",
  paperconference: "conference-paper",
  proceedingsarticle: "conference-paper",
  thesis: "dissertation",
  postedcontent: "preprint",
  other: "",
  document: "",
};

/** The DOI in a doi.org address, also through the proxy of a library. */
function doiOfAddress(url: string): string {
  const [, doi = ""] =
    url.match(
      /^https?:\/\/(?:dx[.-])?doi[.-]org[^/\s]*\/(10\.\d{4,9}\/[^\s?#]+)/i,
    ) ?? [];
  try {
    return decodeURIComponent(doi).toLowerCase();
  } catch {
    return doi.toLowerCase();
  }
}

/** What is known of a reference, in a form that can be compared. */
function describeWork(item: Partial<MisciteItem>) {
  const known = (value: unknown): string[] => (value ? [String(value)] : []);
  const { volume, issue, pages = "" } = readDetails(item);
  const url = tidyName(
    String(item.payload?.zotero_url || item.payload?.url || ""),
  );
  const doi = normalizeDoi(item.doi) || doiOfAddress(url);
  const written = storedTitle(item.title);
  const title = /^untitled( work)?$/i.test(written)
    ? ""
    : readWords(written).join(" ") || fold(written).trim();
  const workType = (item.work_type || "").trim();
  const kind = KINDS[workType.toLowerCase().replace(/[^a-z]/g, "")] ?? workType;
  const isPart = [
    "book-chapter",
    "conference-paper",
    "reference-entry",
  ].includes(kind);
  const source = readWords(item.source_display_name || "")
    .filter((word) => !SMALL_WORDS.includes(word))
    .join(" ");
  const isPreprint =
    kind === "preprint" ||
    PREPRINT_DOI.test(doi) ||
    PREPRINT_SOURCE.test(source);
  const isPublished = source && (isPart || ["article", "book"].includes(kind));
  const [, address = ""] =
    url.toLowerCase().match(/^(?:https?:\/\/)?(?:www\.)?([^#]*[^#/])/) ?? [];
  return {
    doi: known(doi),
    workId: known(shortOpenAlexId(item.openalex_id)),
    title: known(title),
    titleKey: known(title.replace(/ /g, "")),
    year: known(item.publication_year),
    kind: known(kind),
    extent: known(isPart ? "part" : kind === "book" && "whole"),
    stage: known(isPreprint ? "preprint" : isPublished && "published"),
    author: known(tidyName(item.authors?.[0])),
    source: known(source),
    volume: readNumbers(volume),
    issue: readNumbers(issue),
    firstPage: readNumbers(pages.split(/[-\u2010-\u2015]/)[0]),
    address: known(address),
    website: known(address.split("/")[0]),
  };
}

type Work = ReturnType<typeof describeWork>;
type Fact = keyof Work;

const agree = (one: Work, other: Work, ...facts: Fact[]): boolean =>
  facts.every((fact) => one[fact].some((value) => other[fact].includes(value)));

const differ = (one: Work, other: Work, ...facts: Fact[]): boolean =>
  facts.some(
    (fact) =>
      one[fact].length > 0 &&
      other[fact].length > 0 &&
      !agree(one, other, fact),
  );

/** Null when one may be another name of the other, or is not known. */
function isSameSource(one: Work, other: Work): boolean | null {
  if (agree(one, other, "source")) return true;
  // SSRN and arXiv go by many names, and one paper may be on both
  if (one.stage[0] === "preprint" && other.stage[0] === "preprint") return null;
  const [short, long] = [one, other]
    .map(({ source: [name = ""] }) => name.replace(NOT_THE_SOURCE, "").trim())
    .sort(byLength);
  const mayBeSame =
    !short ||
    isWithin(short.split(" "), long.split(" ")) ||
    isShortFor(short, long) ||
    isAscii(short) !== isAscii(long) ||
    // `difflib` counts longer texts in another way: then it is none
    (long.length < 200 && similarity(short, long) > 0.9);
  return mayBeSame ? null : false;
}

/**
 * For two references with different sources. One title may be that of two annual
 * reports, of a thesis and an article, or of chapters in two books. One person
 * may write "Introduction" for two journals, and several journals print one
 * guideline. But a book may have two publishers, and an article may be listed
 * under the repository that keeps a copy.
 */
function areInTwoPlaces(
  one: Work,
  other: Work,
  isByOneAuthor: boolean,
  hasTellingTitle: boolean,
): boolean {
  const kinds = [one.kind[0], other.kind[0]];
  const isIn = (...some: string[]): boolean =>
    kinds.every((kind) => some.includes(kind));
  if (
    !isByOneAuthor ||
    differ(one, other, "kind") ||
    isIn("book-chapter", "reference-entry")
  ) {
    return true;
  }
  if (kinds.includes("book")) return false;
  const areJournals =
    isIn("article") &&
    ![...one.source, ...other.source].some((name) => NOT_A_JOURNAL.test(name));
  return (
    !hasTellingTitle ||
    (areJournals && !agree(one, other, "volume", "firstPage"))
  );
}

/**
 * For two references with different web addresses and one author or source. A
 * paper has several addresses, but organisations give one title to many pages:
 * "FOMC statement", "Annual report".
 */
function areTwoPages(
  one: Work,
  other: Work,
  hasTellingTitle: boolean,
): boolean {
  const isByPerson = [...one.author, ...other.author].some(
    (name) => readAuthor(name)[0].length > 0,
  );
  return (
    !isByPerson &&
    !agree(one, other, "volume", "firstPage") &&
    (!hasTellingTitle || agree(one, other, "website"))
  );
}

/** For two references that share no identifier: what is known of both. */
function hasSameFacts(one: Work, other: Work): boolean {
  if (
    !agree(one, other, "titleKey") ||
    differ(one, other, "workId", "volume", "issue", "firstPage") ||
    differ(one, other, "extent", "stage")
  ) {
    return false;
  }
  // Many an article is online the year before it is printed
  const yearsApart = Math.abs(Number(one.year[0]) - Number(other.year[0]));
  if (
    yearsApart > 1 ||
    (yearsApart === 1 && !agree(one, other, "volume", "firstPage"))
  ) {
    return false;
  }
  if (JSON.stringify(one) === JSON.stringify(other)) return true;
  const hasSameAuthor = isSameAuthor(one.author[0], other.author[0]);
  const hasSameSource = isSameSource(one, other);
  const hasTellingTitle = [one, other].every(
    ({ title }) => title[0].split(" ").length >= TELLING_TITLE_WORDS,
  );
  if (hasSameAuthor === false) return false;
  if (
    hasSameAuthor === null &&
    [...one.kind, ...other.kind].includes("dissertation") &&
    one.author.length > 0 &&
    other.author.length > 0
  ) {
    return false; // Many a thesis is called "Three essays on ..."
  }
  if (
    hasSameSource === false &&
    areInTwoPlaces(one, other, Boolean(hasSameAuthor), hasTellingTitle)
  ) {
    return false;
  }
  if (
    differ(one, other, "address") &&
    (!(hasSameAuthor || hasSameSource) ||
      areTwoPages(one, other, hasTellingTitle))
  ) {
    return false;
  }
  return (
    hasTellingTitle ||
    hasSameAuthor === true ||
    hasSameSource === true ||
    agree(one, other, "volume", "firstPage")
  );
}

/**
 * For two references with one identifier. Chapters, entries and conference papers
 * are often filed under the DOI of the whole book. And now and then a reference
 * carries the DOI of quite another paper.
 */
function isOtherPart(one: Work, other: Work): boolean {
  if (one.title.length === 0 || other.title.length === 0) return false;
  const hasSameAuthor = isSameAuthor(one.author[0], other.author[0]);
  if (hasSameAuthor && agree(one, other, "firstPage")) return false;
  const isPart = [...one.extent, ...other.extent].includes("part");
  const isElsewhere = differ(one, other, "firstPage");
  if (agree(one, other, "titleKey")) {
    return isPart && isElsewhere && hasSameAuthor === false;
  }
  // One of the titles only lacks a subtitle, or spells some words in another way
  const [words, otherWords] = [one, other].map(({ title }) =>
    spellAlike(title[0]),
  );
  const areVersions =
    isWithin(words, otherWords) || isWithin(otherWords, words);
  return isPart
    ? !areVersions ||
        isElsewhere ||
        hasSameAuthor === false ||
        differ(one, other, "extent")
    : !areVersions && (hasSameAuthor === false || isElsewhere);
}

export function isSameWork(
  a: Partial<MisciteItem>,
  b: Partial<MisciteItem>,
): boolean {
  const [one, other] = [describeWork(a), describeWork(b)];
  // Stricter than the server: a preprint and the article may have one OpenAlex
  // ID, but are two references in Zotero
  if (differ(one, other, "doi")) return false;
  return agree(one, other, "doi") || agree(one, other, "workId")
    ? !isOtherPart(one, other)
    : hasSameFacts(one, other);
}
