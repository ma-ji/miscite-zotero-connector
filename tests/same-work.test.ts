import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { MisciteItem } from "../src/modules/miscite-api";
import { isSameWork } from "../src/modules/same-work";

type Work = Partial<MisciteItem>;
type Fact =
  | "source"
  | "type"
  | "doi"
  | "workId"
  | "volume"
  | "issue"
  | "pages"
  | "url";
type Facts = Partial<Record<Fact, string>>;
type Pairs = Record<string, [one: Work, other: Work]>;

/** A reference as the website sends it, with the details that Zotero has. */
const work = (
  title: string,
  year?: number | null,
  author = "",
  facts: Facts = {},
): Work => ({
  title,
  publication_year: year ?? null,
  authors: author ? [author] : [],
  source_display_name: facts.source,
  work_type: facts.type,
  doi: facts.doi,
  openalex_id: facts.workId,
  payload: {
    zotero_volume: facts.volume,
    zotero_issue: facts.issue,
    zotero_pages: facts.pages,
    zotero_url: facts.url,
  },
});

const LONG = "Trust in public institutions and economic growth";
const REPORT = "Annual report and accounts for the year 2020";
const GUIDE = "How to start a nonprofit in Indiana";
const THESIS = "Three essays on corporate finance and governance";
const STATEMENT = "Federal Reserve issues statement on economy";
const PROCEEDINGS =
  "Proceedings of the 2019 Conference of the North American Chapter of the" +
  " Association for Computational Linguistics: Human Language Technologies";

/** The same title, year and author; what differs is told by the facts. */
const pair = (
  title: string,
  author: string,
  one: Facts,
  other: Facts,
): [Work, Work] => [
  work(title, 2019, author, one),
  work(title, 2019, author, other),
];

// The cases of the server's test_same_work.py and a few of our own. Compare the
// two whenever that file changes.
const same: Pairs = {
  "a long title and the year are enough": [
    work(LONG, 2019),
    work(LONG.toUpperCase(), 2019),
  ],
  "a missing year agrees with any": [work(LONG, 2019), work(LONG)],
  "six words are a long title": pair(
    "Trust in government and economic growth",
    "",
    { source: "Nature" },
    {},
  ),
  "a short title, and the author": [
    work("Trust", 2019, "Ann Adams"),
    work("Trust", 2019, "Adams, A."),
  ],
  "a short title, and the journal with other dots": pair(
    "Trust",
    "",
    { source: "J. Trust Res." },
    { source: "J Trust Res" },
  ),
  "a short title, and the journal without its article": [
    work("Trust", 2019, "", { source: "The Journal of Politics" }),
    work("Trust", null, "", { source: "Journal of Politics" }),
  ],
  "a short title, volume and page": [
    work("Trust", 2019, "", { volume: "7", pages: "S12-S20" }),
    work("Trust", null, "", { volume: "07", pages: "12" }),
  ],
  "a short title, volume, page, and the journal in short": pair(
    "Editorial",
    "",
    { source: "J. Appl. Psychol.", volume: "104", pages: "1" },
    { source: "Journal of Applied Psychology", volume: "104", pages: "1" },
  ),
  "nothing tells the two apart": pair("Annual report", "", {}, {}),
  "a journal has several names": pair(
    LONG,
    "",
    { source: "J. Appl. Psychol." },
    { source: "Journal of Applied Psychology" },
  ),
  "an acronym of the journal": pair(
    LONG,
    "",
    { source: "APSR" },
    { source: "American Political Science Review" },
  ),
  "an acronym that leaves words out": pair(
    LONG,
    "",
    { source: "PNAS" },
    {
      source:
        "Proceedings of the National Academy of Sciences of the United States of America",
    },
  ),
  "a wrong letter in the name of the journal": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "Amercian Sociological Review", type: "article" },
    { source: "American Sociological Review", type: "article" },
  ),
  "a book has several names, too": pair(
    "Trust",
    "A. Adams",
    { source: "Handbook of Trust", type: "chapter" },
    { source: "The Handbook of Trust, 2nd ed.", type: "book-chapter" },
  ),
  "also a very long one": pair(
    LONG,
    "",
    { source: PROCEEDINGS },
    { source: `${PROCEEDINGS}, Volume 1 (Long and Short Papers)` },
  ),
  "one journal in two languages": pair(
    LONG,
    "",
    { source: "管理世界" },
    { source: "Management World" },
  ),
  "Chinese titles have no spaces": [
    work("信任与社会治理研究", 2019),
    work("信任与社会治理研究", 2019, "王伟"),
  ],
  punctuation: [
    work("Citizens’ groups and non‑profit work – a review.", 2019),
    work("Citizens' groups and nonprofit work - a review", 2019),
  ],
  Turkish: [
    work("İstanbul'da sivil toplum ve güven üzerine", 2019),
    work("istanbul'da sivil toplum ve güven üzerine", 2019),
  ],
  "Greek capitals have no accents": [
    work("ΕΜΠΙΣΤΟΣΥΝΗ ΣΤΟΥΣ ΘΕΣΜΟΥΣ", 2019, "A. Adams"),
    work("Εμπιστοσύνη στους θεσμούς", 2019, "A. Adams"),
  ],
  "Arabic without its vowels": [
    work("مُحَمَّد", 2019, "A. Adams"),
    work("محمد", 2019, "A. Adams"),
  ],
  "Hebrew without its vowels": [
    work("שָׁלוֹם", 2019, "A. Adams"),
    work("שלום", 2019, "A. Adams"),
  ],
  "Sinhala without the sign that joins two letters": [
    work("ශ්\u200dරී", 2019, "A. Adams"),
    work("ශ්රී", 2019, "A. Adams"),
  ],
  "narrow Japanese letters": [
    work("ｶﾞｰﾄﾞ", 2019, "A. Adams"),
    work("ガード", 2019, "A. Adams"),
  ],
  "a soft hyphen from a PDF": [
    work("Trust and co\u00adoperation", 2019, "A. Adams"),
    work("Trust and cooperation", 2019, "A. Adams"),
  ],
  "and, or its sign": [
    work("Trust & Power", 2019, "A. Adams"),
    work("Trust and power", 2019, "A. Adams"),
  ],
  "a title without words": pair("???", "Ann Adams", {}, {}),
  "a double issue": pair(
    LONG,
    "",
    { volume: "Vol. 3", issue: "1-2" },
    { volume: "3", issue: "1" },
  ),
  "online the year before": [
    work(LONG, 2018, "", { volume: "3", pages: "1" }),
    work(LONG, 2019, "", { volume: "3", pages: "1" }),
  ],
  "the author counts more than the publisher": pair(
    LONG,
    "Ann Adams",
    { source: "Sage", type: "book" },
    { source: "Russell Press", type: "book" },
  ),
  "also with a short title": pair(
    "Trust",
    "Ann Adams",
    { source: "Sage", type: "book" },
    { source: "Russell Press" },
  ),
  "a repository as the journal": pair(
    LONG,
    "Ann Adams",
    { source: "World Politics", type: "article" },
    { source: "Digital Commons", type: "article" },
  ),
  "a repository, and a type that says nothing": pair(
    LONG,
    "Ann Adams",
    { source: "World Politics", type: "article" },
    { source: "ResearchGate", type: "other" },
  ),
  "a repository as the book of a chapter": pair(
    LONG,
    "Ann Adams",
    { source: "Handbook of Trust", type: "chapter" },
    { source: "Digital Commons" },
  ),
  "a publisher as the book of a chapter": pair(
    "Trust",
    "Ann Adams",
    { source: "Oxford University Press eBooks", type: "book-chapter" },
    { source: "The Oxford Handbook of Trust", type: "book-chapter" },
  ),
  "the address of a repository": pair(
    LONG,
    "Ann Adams",
    { url: "https://journal.example.org/7" },
    { url: "https://repository.example.edu" },
  ),
  "a thesis": [
    work(THESIS, 2019, "Xin Wang", {
      source: "Indiana University",
      type: "thesis",
    }),
    work(THESIS, 2019, "Wang, X.", { type: "dissertation" }),
  ],
  "a thesis without its author": [
    work(THESIS, 2019, "Xin Wang", { type: "thesis" }),
    work(THESIS, 2019, "", { type: "thesis" }),
  ],
  "a report that is on a preprint server, too": pair(
    LONG,
    "Ann Adams",
    { doi: "10.2139/ssrn.33" },
    { source: "World Bank", type: "report" },
  ),
  "a working paper and a reference that does not say where": pair(
    LONG,
    "",
    { source: "Available at SSRN 33", type: "article" },
    { type: "article" },
  ),
  "two names of one preprint server": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "SSRN Electronic Journal", type: "preprint" },
    { source: "Available at SSRN 33", type: "article" },
  ),
  "the number of the preprint in the name": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "arXiv (Cornell University)", type: "preprint" },
    { source: "arXiv preprint arXiv:1706.03762", type: "article" },
  ),
  "a preprint on two servers": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "SocArXiv", type: "preprint" },
    { source: "OSF", type: "article" },
  ),
  "a series of working papers": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "National Bureau of Economic Research", type: "report" },
    { source: "NBER Working Paper", type: "article" },
  ),
  "a series of discussion papers": pair(
    "Trust and growth",
    "Ann Adams",
    { source: "Institute of Labor Economics (IZA)", type: "report" },
    { source: "IZA Discussion Paper", type: "article" },
  ),
  "a conference in short": pair(
    "Trust and growth",
    "Ann Adams",
    {
      source: "Proceedings of the 2019 CHI Conference on Human Factors",
      type: "conferencePaper",
    },
    { source: "CHI 2019", type: "article" },
  ),
  "volume and page count more than the name of the journal": pair(
    LONG,
    "Ann Adams",
    { source: "Voluntas", type: "article", volume: "3", pages: "1" },
    {
      source: "Int. J. Nonprofit Org.",
      type: "article",
      volume: "3",
      pages: "1",
    },
  ),
  "a paper has several addresses": pair(
    "Trust",
    "Ann Adams",
    { url: "https://www.jstor.org/stable/33" },
    { url: "https://www.jstor.org/stable/33?seq=1" },
  ),
  "also without an author": pair(
    LONG,
    "",
    { source: "Nature", volume: "3", pages: "1", url: "https://nature.com/3" },
    {
      source: "Nature",
      volume: "3",
      pages: "1",
      url: "https://nature.com/3.pdf",
    },
  ),
  "and a report": pair(
    LONG,
    "World Bank",
    { url: "https://www.worldbank.org/trust" },
    { url: "https://hdl.handle.net/10986/33" },
  ),
  "one web page under two addresses": pair(
    "About us",
    "",
    { url: "https://www.oxfam.org/about/#team" },
    { url: "http://oxfam.org/about" },
  ),
};

const different: Pairs = {
  year: [work(LONG, 2019), work(LONG, 2020)],
  "two years": [
    work(LONG, 2019, "", { volume: "3", pages: "1" }),
    work(LONG, 2021, "", { volume: "3", pages: "1" }),
  ],
  DOI: pair(LONG, "", { doi: "10.1/a" }, { doi: "10.1/b" }),
  "OpenAlex ID": pair(LONG, "", { workId: "W1" }, { workId: "W2" }),
  author: [work(LONG, 2019, "Ann Adams"), work(LONG, 2019, "Bo Berg")],
  volume: pair(LONG, "", { volume: "3" }, { volume: "4" }),
  issue: pair(LONG, "", { issue: "1" }, { issue: "2" }),
  season: pair(LONG, "", { issue: "Winter" }, { issue: "Spring" }),
  "first page": pair(LONG, "", { pages: "1-9" }, { pages: "101-9" }),
  chapter: pair(LONG, "", { type: "book" }, { type: "book-chapter" }),
  "conference paper": pair(
    LONG,
    "",
    { type: "book" },
    { type: "conferencePaper" },
  ),
  "entry of an encyclopedia": pair(
    LONG,
    "",
    { type: "book" },
    { type: "encyclopediaArticle" },
  ),
  "no title": pair("", "", {}, {}),
  "a word for no title": pair("Untitled", "Ann Adams", {}, {}),
  "two words for no title": pair("Untitled work", "Ann Adams", {}, {}),
  reports: [
    work("Annual report", 2015, "", { source: "Oxfam" }),
    work("Annual report", null, "", { source: "Sida" }),
  ],
  "a short title says little": pair("Editorial", "", { source: "Nature" }, {}),
  "so do five words": pair(
    "Trust in government and growth",
    "",
    { source: "Nature" },
    {},
  ),
  journal: pair("Editorial", "", { source: "Nature" }, { source: "Science" }),
  "a journal that is not short for the other": pair(
    LONG,
    "",
    { source: "Science" },
    { source: "Conscience" },
  ),
  "the acronym of another journal": pair(
    LONG,
    "",
    { source: "ASR" },
    { source: "Psychological Science Review" },
  ),
  "the abbreviation of another journal": pair(
    LONG,
    "",
    { source: "J Appl Phys" },
    { source: "Journal of Applied Psychology" },
  ),
  "one author in two journals": pair(
    "Introduction",
    "Ann Adams",
    { source: "Voluntas", type: "article" },
    { source: "World Politics", type: "article" },
  ),
  "or in two places of any kind": pair(
    "Introduction",
    "Ann Adams",
    { source: "Voluntas" },
    { source: "World Politics" },
  ),
  "a guideline printed in two journals": pair(
    LONG,
    "Ann Adams",
    { source: "BMJ", type: "article" },
    { source: "PLoS Medicine", type: "article" },
  ),
  "introductions to two books": [
    work("Introduction", 2019, "Ann Adams", {
      source: "Handbook of Trust",
      type: "book-chapter",
    }),
    work("Introduction", 2019, "Bo Berg", {
      source: "Urban Governance",
      type: "book-chapter",
    }),
  ],
  "and by one author": pair(
    "Introduction",
    "Ann Adams",
    { source: "Handbook of Trust", type: "bookSection" },
    { source: "Urban Governance", type: "bookSection" },
  ),
  "a chapter printed in two books": pair(
    LONG,
    "Ann Adams",
    { source: "Handbook of Trust", type: "book-chapter" },
    { source: "Urban Governance", type: "book-chapter" },
  ),
  "an entry printed in two books": pair(
    LONG,
    "Ann Adams",
    { source: "Handbook of Trust", type: "reference-entry" },
    { source: "Urban Governance", type: "reference-entry" },
  ),
  "reports of two charities": pair(
    REPORT,
    "",
    { source: "Oxfam", type: "report" },
    { source: "Save the Children", type: "report" },
  ),
  "a working paper and the article": pair(
    LONG,
    "Ann Adams",
    { source: "Available at SSRN 33", type: "article" },
    { source: "World Politics", type: "article" },
  ),
  "a working paper and the chapter": pair(
    LONG,
    "Ann Adams",
    { doi: "10.2139/ssrn.33" },
    { source: "Handbook of Trust", type: "chapter" },
  ),
  "a preprint, by its type": pair(
    LONG,
    "Ann Adams",
    { type: "preprint" },
    { source: "World Politics", type: "article" },
  ),
  "a preprint, by its DOI": pair(
    LONG,
    "Ann Adams",
    { doi: "10.31235/osf.io/abcde" },
    { source: "World Politics", type: "article" },
  ),
  "a preprint, by its server": pair(
    "Trust",
    "Ann Adams",
    { source: "SSRN", type: "preprint" },
    { source: "World Politics" },
  ),
  "a thesis and the article": pair(
    LONG,
    "Ann Adams",
    { source: "Indiana University", type: "thesis" },
    { source: "World Politics", type: "article" },
  ),
  "two theses": [
    work(THESIS, 2019, "Xin Wang", { type: "thesis" }),
    work(THESIS, 2019, "Lei Wang", { type: "thesis" }),
  ],
  "a thesis and a book": [
    work(THESIS, 2019, "Xin Wang", { type: "thesis" }),
    work(THESIS, 2019, "Lei Wang", { type: "book" }),
  ],
  "two web pages": pair(
    GUIDE,
    "",
    { url: "https://www.in.gov/start/" },
    { url: "https://law.example.org/start" },
  ),
  "two web pages with a short title": pair(
    "Home",
    "",
    { url: "https://a.org" },
    { url: "https://b.org" },
  ),
  "two pages of one website": pair(
    STATEMENT,
    "Federal Reserve Board",
    { url: "https://fed.gov/3" },
    { url: "https://fed.gov/4" },
  ),
  "or of one newspaper": pair(
    "Letters to the editor",
    "",
    { source: "The Economist", url: "https://economist.com/03/07" },
    { source: "The Economist", url: "https://economist.com/06/20" },
  ),
  "offices of one name in two countries": pair(
    "Census 2011",
    "Central Statistics Office",
    { url: "https://cso.ie/census" },
    { url: "https://cso.gov.bw/census" },
  ),
  "C and C++": [
    work("Algorithms in C", 1998, "Ann Adams"),
    work("Algorithms in C++", 1998, "Ann Adams"),
  ],
  "C++ and C#": [
    work("Algorithms in C++", 1998, "Ann Adams"),
    work("Algorithms in C#", 1998, "Ann Adams"),
  ],
  "Hindi, politics and politicians": [
    work("भारतीय राजनीति", 2015, "Ann Adams"),
    work("भारतीय राजनेता", 2015, "Ann Adams"),
  ],
  "the same in Bengali": [
    work("রাজনীতি", 2015, "Ann Adams"),
    work("রাজনেতা", 2015, "Ann Adams"),
  ],
  "Thai, news and rice": [
    work("ข่าว", 2015, "Ann Adams"),
    work("ข้าว", 2015, "Ann Adams"),
  ],
  "Burmese, oil and to boil": [
    work("ဆီ", 2015, "Ann Adams"),
    work("ဆူ", 2015, "Ann Adams"),
  ],
  "Japanese, bus and pass": [
    work("バスの利用", 2015, "Ann Adams"),
    work("パスの利用", 2015, "Ann Adams"),
  ],
  "Japanese, card and guard": [
    work("カード", 2015, "Ann Adams"),
    work("ガード", 2015, "Ann Adams"),
  ],

  // Stricter than the server
  "two DOIs, although they share an OpenAlex ID": pair(
    "A preprint",
    "",
    { doi: "10.1/a", workId: "W1" },
    { doi: "10.1/b", workId: "W1" },
  ),
};

const chapter = (title: string, author = "", facts: Facts = {}): Work =>
  work(title, 2019, author, {
    doi: "10.1/handbook",
    type: "book-chapter",
    ...facts,
  });
const article = (title: string, author = "", facts: Facts = {}): Work =>
  chapter(title, author, { type: "article", ...facts });
const book = (type: string): Work => chapter("Trust", "Ann Adams", { type });

const sameUnderOneDoi: Pairs = {
  "maybe only a subtitle": [chapter("Trust and power"), book("")],
  punctuation: [chapter("Trust & Power."), chapter("Trust, power")],
  "a subtitle": [
    chapter("Trust and power"),
    chapter("Trust and power: A review"),
  ],
  spelling: [
    chapter("Trust in organisations"),
    chapter("Trust in organizations"),
  ],
  "more of it": [
    chapter("U.S. labour programmes"),
    chapter("US labor program"),
  ],
  "a wrong page": [
    chapter("Introduction", "", { pages: "1" }),
    chapter("Introduction", "", { pages: "99" }),
  ],
  "the editor of the book as the author": [
    chapter("Introduction", "Ann Adams"),
    chapter("Introduction", "Bo Berg"),
  ],
  "a translated title": [
    chapter("Vertrauen und Macht", "Ann Adams", { pages: "12" }),
    chapter("Trust and power", "Adams, A.", { pages: "12" }),
  ],
  "no title to compare": [chapter("Trust and power"), chapter("")],
  "an article has its own": [article("Vertrauen"), article("Trust")],
  "and one title is one article": [
    article(LONG, "Ann Adams", { pages: "1" }),
    article(LONG, "Bo Berg", { pages: "e0123" }),
  ],
  "a subtitle, and a translator as the author": [
    article("Bowling alone", "Robert Putnam"),
    article("Bowling alone: America's declining social capital", "Bo Berg"),
  ],
};

const differentUnderOneDoi: Pairs = {
  "two chapters": [chapter("Trust and power"), chapter("Trust and markets")],
  "the book": [chapter("Trust and power"), book("book")],
  "two similar words": [
    chapter("Qualitative research"),
    chapter("Quantitative research"),
  ],
  "two countries": [chapter("Trust in Austria"), chapter("Trust in Australia")],
  "one word may tell": [chapter("Trust, part one"), chapter("Trust, part two")],
  "one digit, too": [chapter("Trust, part 1"), chapter("Trust, part 2")],
  "a short one": [
    chapter("Trust among male voters"),
    chapter("Trust among female voters"),
  ],
  author: [
    chapter("Introduction", "Ann Adams"),
    chapter("Introduction to part two", "Bo Berg"),
  ],
  page: [
    chapter("Introduction", "", { pages: "1" }),
    chapter("Introduction to part two", "", { pages: "99" }),
  ],
  "author and page": [
    chapter("Introduction", "Ann Adams", { pages: "1" }),
    chapter("Introduction", "Bo Berg", { pages: "99" }),
  ],
  "entries of a dictionary": [
    chapter("Charity", "Ann Adams", { type: "dictionaryEntry" }),
    chapter("Volunteer", "Bo Berg", { type: "dictionaryEntry" }),
  ],
  "conference papers": [
    chapter("Charity", "Ann Adams", { type: "conference-paper" }),
    chapter("Volunteer", "Bo Berg", { type: "conference-paper" }),
  ],
  "book reviews": [
    article("Charity", "Ann Adams"),
    article("Volunteer", "Bo Berg"),
  ],
  "a DOI that was copied from another": [
    article("Vertrauen", "", { pages: "1" }),
    article("Civic life", "", { pages: "300" }),
  ],
  "also by one author": [
    article("Bowling alone", "Robert Putnam", { pages: "65" }),
    article("Tuning in, tuning out", "Robert Putnam", { pages: "664" }),
  ],
  "and on the same page": [
    article("Bowling alone", "Robert Putnam", { pages: "1" }),
    article("Civic life", "Bo Berg", { pages: "1" }),
  ],
};

type Answer = "same" | "unclear" | "different";
/** First authors of one title. */
const names: Array<[one: string, other: string, answer: Answer]> = [
  ["Bo van der Berg", "Berg, B. van der", "same"],
  ["Bo van der Berg", "Berg, B.", "same"],
  ["van der Berg, Bo", "Bo van der Berg", "same"],
  ["Gabriel García Márquez", "Garcia Marquez, G.", "same"],
  ["Gabriel García Márquez", "García, Gabriel", "same"],
  ["Gabriel García Márquez", "García, G.", "same"],
  ["Gabriel García", "García Márquez, G.", "same"],
  ["Martin Luther King, Jr.", "King, M. L.", "same"],
  ["Henry Louis, Jr. Gates", "Gates, H. L.", "same"],
  ["Wei Wang", "Wang Wei", "same"],
  ["王伟", "王 伟", "same"],
  ["Jan-Werner Müller", "Mueller, J.-W.", "same"],
  ["Jan-Werner Müller", "Jan Werner Muller", "same"],
  ["Søren Østergård", "Oestergaard, S.", "same"],
  ["Ana Đorđević", "Djordjevic, A.", "same"],
  ["Ana Đorđević", "Dordevic, A.", "same"],
  ["Ann O’Brien", "OBrien, Ann", "same"],
  ["Ann O'Brien", "Ann O Brien", "same"],
  ["Ann O'Brien", "OBrien, A.", "same"],
  ["Anna Weiß", "Weiss, A.", "same"],
  ["Kim", "Jiwon Kim", "same"],
  ["OECD", "Organisation for Economic Co-operation and Development", "same"],
  ["OECD", "Organisation for Economic Cooperation and Development", "same"],
  ["UNICEF", "United Nations Children's Fund", "same"],
  ["World Bank", "The World Bank Group", "same"],
  ["World Health Organisation", "World Health Organization", "same"],
  ["Ministry of Labour & Defence", "Ministry of Labor and Defense", "same"],
  ["National Institute of Health", "National Institutes of Health", "same"],
  ["U.S. Department of Education", "United States Dept. of Education", "same"],
  ["UN", "United Nations", "same"],
  ["Ministry of Health, Zambia", "Zambia, Ministry of Health", "same"],
  ["Nesta Research Group", "Nesta Research", "same"],
  ["Nesta Research Inc.", "Nesta Research", "same"],
  ["Nesta Research LLC", "Nesta Research", "same"],
  ["Nesta Research Ltd", "Nesta Research", "same"],
  ["Jiwon Kim", "Minseo Kim", "unclear"],
  ["Bob Putnam", "Robert Putnam", "unclear"],
  ["Ann Adams", "A.", "unclear"],
  ["王伟", "Wang Wei", "unclear"],
  ["王 伟", "Wang Wei", "unclear"],
  ["Владимир Гельман", "Vladimir Gelman", "unclear"],
  ["World Bank", "IBRD", "unclear"],
  ["World Bank", "世界银行", "unclear"],
  ["World Bank", "Stephen Knack", "unclear"],
  ["??", "Stephen Knack", "unclear"],
  ["??", "…", "unclear"],
  [
    "Center for Disease Control",
    "Centers for Disease Control and Prevention",
    "unclear",
  ],
  ["CDC", "Centers for Disease Control and Prevention", "unclear"],
  ["House of Commons", "House of Commons Education Committee", "unclear"],
  [
    "Natl. Bureau of Economic Research",
    "National Bureau of Economic Research",
    "unclear",
  ],
  ["WHO", "World Health Organization Regional Office for Africa", "unclear"],
  ["王伟", "李娜", "different"],
  ["王 伟", "王 伟 明", "different"],
  ["Jan van der Berg", "Jan van der Meer", "different"],
  ["J. R.", "Robert Putnam", "different"],
  ["Ann Adams", "Adam Smith", "different"],
  ["Knack, S.", "Keefer, P.", "different"],
  ["Oxfam", "Save the Children", "different"],
  ["Bank of England", "Bank of Finland", "different"],
  ["WHO", "OECD", "different"],
  ["WHO", "WTO", "different"],
  ["WORLD HEALTH ORGANIZATION", "World Bank", "different"],
  ["Government of Niger", "Government of Nigeria", "different"],
  ["Government of Guinea", "Government of Guinea-Bissau", "different"],
  ["Government of Sudan", "Government of South Sudan", "different"],
  ["Ministry of Health, Zambia", "Ministry of Health, Gambia", "different"],
  ["Statistics Austria", "Statistics Australia", "different"],
  ["Gov. of North Carolina", "Government of South Carolina", "different"],
];

const DOI = "10.1002/(SICI)1097-0266(199708)18:7<509::AID-SMJ882>3.0.CO;2-Z";
/** Web addresses, and the DOI that each of them has. */
const addresses: Array<[url: string, doi: string]> = [
  ["https://doi.org/10.1086/210172", "10.1086/210172"],
  ["http://dx.doi.org/10.1086/210172", "10.1086/210172"],
  ["https://doi-org.proxy.example.edu/10.1086/210172", "10.1086/210172"],
  ["https://doi.org/10.1086/210172?mobile=1#top", "10.1086/210172"],
  ["https://doi.org/10.1000/a%2Fb", "10.1000/a/b"],
  [`https://doi.org/${DOI.replace("<", "%3C").replace(">", "%3E")}`, DOI],
  ["https://doi.org/10.1000/100%", "10.1000/100%"],
];

describe("isSameWork", () => {
  const tables: Array<[pairs: Pairs, expected: boolean, title: string]> = [
    [same, true, "takes two for one"],
    [different, false, "keeps two apart"],
    [sameUnderOneDoi, true, "one DOI, one work"],
    [differentUnderOneDoi, false, "one DOI, two works"],
  ];
  for (const [pairs, expected, title] of tables) {
    for (const [how, [one, other]] of Object.entries(pairs)) {
      it(`${title}: ${how}`, () => {
        assert.equal(isSameWork(one, other), expected);
        assert.equal(isSameWork(other, one), expected);
      });
    }
  }

  it("compares names as people write them", () => {
    for (const [one, other, answer] of names) {
      // A long title is that of one work unless something differs; a short one
      // needs something else that agrees
      for (const [title, expected] of [
        [LONG, answer !== "different"],
        ["Trust", answer === "same"],
      ] as const) {
        const [a, b] = [work(title, 2019, one), work(title, 2019, other)];
        const how = `${title}: ${one} / ${other}`;
        assert.equal(isSameWork(a, b), expected, how);
        assert.equal(isSameWork(b, a), expected, how);
      }
    }
  });

  it("reads the DOI in a web address, unless the reference has another", () => {
    for (const [url, doi] of addresses) {
      const filed = work("Trust", 2019, "", { doi });
      const found = work("", null, "", { url });
      assert.equal(isSameWork(filed, found), true, url);
      assert.equal(isSameWork(found, filed), true, url);
      const corrected = work("Trust", 2019, "", { url, doi: "10.1000/x" });
      assert.equal(isSameWork(filed, corrected), false, url);
    }
    // A DOI on the page of a publisher may be that of another work
    const page = { url: "https://example.org/cited-by/10.1086/210172" };
    const filed = work("Trust", 2019, "", { doi: "10.1086/210172" });
    assert.equal(isSameWork(filed, work("", null, "", page)), false);
  });
});
