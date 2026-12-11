import { foldTerm } from "./tokenize.js";

/**
 * Function words and chat filler in the two languages the corpus is written in.
 * A hand-written list, small on purpose: a word that carries a topic in some
 * session must stay a candidate, so a word is here only when it carries none in
 * any session. That rule also keeps one language's list out of the other's
 * vocabulary: `car`, `son`, `ton`, `par` and `sans` are French function words and
 * English content words, so they stay out, and the inverse session count already
 * pushes a French session's repeated `car` to the bottom. Tokens under three
 * characters never reach the index, so the lists
 * hold no shorter word. Written with their accents; folded when loaded, because
 * the index holds folded terms.
 */
const ENGLISH = `
about above after again all also always and another any are because been before being below between both but
can cannot could did does doing done down during each even every few for from further get gets getting got
had has have having her here hers him his how however into its itself just let like make many may might more
most much must myself need needs not now off once one only other our ours out over own per please really
same shall she should since some still such than that the their theirs them then there these they thing
things this those through too under until upon use used using very want wants was way well were what when
where whether which while who whom whose why will with within without would yes you your yours yet
okay thanks thank sure maybe actually already anything everything something nothing look looks see
`;

const FRENCH = `
afin ainsi alors apres assez aucun aussi autre autres avant avec avoir beaucoup bien cela celle celles celui ces cet
cette ceux chaque chez comme comment dans dedans des depuis dessous dessus donc dont elle elles encore entre est
etaient etait etant ete etes etre faire fait faut fois hors ici ils jamais jusqu laquelle les lequel leur leurs
lors lorsque lui mais meme mes moins mon notre nous nos oui parce pas peu peut plus plupart pour pourquoi
puis quand que quel quelle quelles quels qui quoi sera seront ses sinon sont sous sur tant tes toi
tous tout toute toutes tres trop une uns vos votre vous deja donc voir veux veut voudrais merci
aux avais avait avaient avons avez ont ayant aurai auras aurait auraient aurons aurez auront
soit soient suis sommes serai seras serait seraient serons serez etais etions etiez fus fut furent
avions aviez aura aurais aurions auriez aie aies ait ayons ayez aient eut eurent etes serais serions seriez sois soyons soyez fumes futes etant
`;

const words = (list: string): string[] => list.split(/\s+/).filter((w) => w.length > 0);

const STOPWORDS: ReadonlySet<string> = new Set([...words(ENGLISH), ...words(FRENCH)].map(foldTerm));

/** True for a term that carries no topic, in English or in French. */
export function isStopword(term: string): boolean {
	return STOPWORDS.has(term);
}
