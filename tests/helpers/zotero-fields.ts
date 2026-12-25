/**
 * The fields of every item type, from the schema that Zotero 7.0.32 and 10.0.10
 * ship. `caseName=title` means: this type stores the base field `title` as
 * `caseName`. Zotero refuses a field that is not listed for the type, and reads
 * a base field of such a type as empty unless it is asked for the mapping.
 */
const SCHEMA = `
annotation:
artwork: title abstractNote artworkMedium=medium artworkSize date eventPlace DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
attachment: title accessDate url
audioRecording: title abstractNote audioRecordingFormat=medium seriesTitle volume numberOfVolumes label=publisher place date runningTime ISBN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
bill: title abstractNote billNumber=number code codeVolume=volume section codePages=pages legislativeBody=authority session history date DOI citationKey url accessDate shortTitle language rights extra
blogPost: title abstractNote blogTitle=publicationTitle websiteType=type date DOI citationKey url accessDate ISSN shortTitle language rights extra
book: title abstractNote series seriesNumber volume numberOfVolumes edition date publisher place originalDate originalPublisher originalPlace format=medium numPages ISBN DOI citationKey url accessDate ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
bookSection: title abstractNote bookTitle=publicationTitle series seriesNumber volume numberOfVolumes edition date publisher place originalDate originalPublisher originalPlace format=medium pages ISBN DOI citationKey url accessDate ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
case: caseName=title abstractNote court=authority dateDecided=date docketNumber=number reporter reporterVolume=volume firstPage=pages history DOI citationKey url accessDate shortTitle language rights extra
computerProgram: title abstractNote seriesTitle versionNumber date system company=publisher place programmingLanguage rights citationKey url accessDate DOI ISBN archive archiveLocation libraryCatalog callNumber shortTitle extra
conferencePaper: title abstractNote proceedingsTitle=publicationTitle conferenceName publisher place date eventPlace volume issue numberOfVolumes pages series seriesNumber DOI ISBN citationKey url accessDate ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
dataset: title abstractNote identifier=number type versionNumber date repository=publisher repositoryLocation=place format=medium DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
dictionaryEntry: title abstractNote dictionaryTitle=publicationTitle series seriesNumber volume numberOfVolumes edition date publisher place pages ISBN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
document: title abstractNote type date publisher place DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
email: subject=title abstractNote date DOI citationKey url accessDate shortTitle language rights extra
encyclopediaArticle: title abstractNote encyclopediaTitle=publicationTitle series seriesNumber volume numberOfVolumes edition date publisher place pages ISBN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
film: title abstractNote distributor=publisher place date genre=type videoRecordingFormat=medium runningTime DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
forumPost: title abstractNote forumTitle=publicationTitle postType=type date DOI citationKey url accessDate shortTitle language rights extra
hearing: title abstractNote committee publisher numberOfVolumes documentNumber=number pages legislativeBody=authority session history date place DOI citationKey url accessDate shortTitle language rights extra
instantMessage: title abstractNote date DOI citationKey url accessDate shortTitle language rights extra
interview: title abstractNote interviewMedium=medium date publisher place DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
journalArticle: title abstractNote publicationTitle publisher place date volume issue section partNumber partTitle pages series seriesTitle seriesText journalAbbreviation DOI citationKey url accessDate PMID PMCID ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
letter: title abstractNote letterType=type date eventPlace DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
magazineArticle: title abstractNote publicationTitle publisher place date volume issue pages ISSN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
manuscript: title abstractNote manuscriptType=type institution=publisher place date numPages number DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
map: title abstractNote mapType=type scale seriesTitle edition publisher place date DOI ISBN citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
newspaperArticle: title abstractNote publicationTitle publisher place date volume issue edition section pages ISSN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
note:
patent: title abstractNote place country assignee issuingAuthority=authority patentNumber=number filingDate pages applicationNumber priorityNumbers issueDate=date priorityDate=originalDate references legalStatus=status DOI citationKey url accessDate shortTitle language rights extra
podcast: title abstractNote seriesTitle episodeNumber=number audioFileType=medium date publisher place runningTime DOI citationKey url accessDate shortTitle language rights extra
preprint: title abstractNote genre=type repository=publisher archiveID=number place date series seriesNumber DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
presentation: title abstractNote presentationType=type date meetingName place series sessionTitle=publicationTitle DOI citationKey url accessDate shortTitle language rights extra
radioBroadcast: title abstractNote programTitle=publicationTitle episodeNumber=number audioRecordingFormat=medium network=publisher place date runningTime DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
report: title abstractNote reportNumber=number reportType=type institution=publisher place date seriesTitle seriesNumber pages DOI ISBN citationKey url accessDate ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
standard: title abstractNote organization=authority committee type number versionNumber edition status date publisher place partNumber partTitle ISBN DOI citationKey url accessDate archive archiveLocation shortTitle numPages language libraryCatalog callNumber rights extra
statute: nameOfAct=title abstractNote code codeNumber publicLawNumber=number dateEnacted=date pages section session history DOI citationKey url accessDate shortTitle language rights extra
thesis: title abstractNote thesisType=type university=publisher place date series seriesNumber numPages DOI ISBN citationKey url accessDate ISSN archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
tvBroadcast: title abstractNote programTitle=publicationTitle episodeNumber=number videoRecordingFormat=medium network=publisher place date runningTime DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
videoRecording: title abstractNote videoRecordingFormat=medium seriesTitle volume numberOfVolumes studio=publisher place date runningTime ISBN DOI citationKey url accessDate archive archiveLocation shortTitle language libraryCatalog callNumber rights extra
webpage: title abstractNote websiteTitle=publicationTitle websiteType=type date publisher place DOI citationKey url accessDate shortTitle language rights extra
`;

/** The roles that every item type knows, its main one first. */
const CREATOR_TYPES = `
artwork: artist contributor
audioRecording: performer originalCreator composer wordsBy translator contributor
bill: sponsor cosponsor contributor
blogPost: author translator commenter contributor
book: author contributor editor translator seriesEditor
bookSection: author contributor editor bookAuthor translator seriesEditor
case: author counsel contributor
computerProgram: programmer contributor
conferencePaper: author contributor editor translator seriesEditor
dataset: author contributor
dictionaryEntry: author contributor editor translator seriesEditor
document: author contributor editor translator reviewedAuthor
email: author translator contributor recipient
encyclopediaArticle: author contributor editor translator seriesEditor
film: director producer scriptwriter castMember host guest narrator translator contributor
forumPost: author contributor
hearing: contributor
instantMessage: author contributor recipient
interview: interviewee contributor interviewer translator
journalArticle: author contributor editor translator reviewedAuthor
letter: author recipient contributor translator
magazineArticle: author contributor translator reviewedAuthor
manuscript: author contributor translator
map: cartographer contributor seriesEditor
newspaperArticle: author contributor translator reviewedAuthor
patent: inventor attorneyAgent contributor
podcast: podcaster guest producer executiveProducer seriesCreator director scriptwriter castMember translator contributor
preprint: author contributor editor translator reviewedAuthor
presentation: presenter chair organizer contributor translator
radioBroadcast: creator host guest producer executiveProducer seriesCreator director scriptwriter castMember translator contributor
report: author editor contributor translator seriesEditor
standard: author editor contributor
statute: author contributor
thesis: author contributor
tvBroadcast: director producer executiveProducer seriesCreator scriptwriter castMember host guest narrator translator contributor
videoRecording: creator director producer scriptwriter executiveProducer castMember host guest narrator translator contributor
webpage: author contributor translator
`;

export const ZOTERO_CREATOR_TYPES = new Map<string, string[]>(
  CREATOR_TYPES.trim()
    .split("\n")
    .map((line) => {
      const [type, roles] = line.split(": ");
      return [type, roles.split(" ")];
    }),
);

/** Item type → its field names → the base field each stands for, if any. */
export const ZOTERO_FIELDS = new Map<string, Map<string, string | null>>(
  SCHEMA.trim()
    .split("\n")
    .map((line) => {
      const [type, fields] = line.split(":");
      return [
        type,
        new Map(
          (fields.trim() ? fields.trim().split(" ") : []).map((entry) => {
            const [name, base] = entry.split("=");
            return [name, base ?? null];
          }),
        ),
      ];
    }),
);
