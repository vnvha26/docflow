import { extractSnippet, foldVietnamese, foldWithMap } from '../search/search-text';
import {
  AnswerOutput, MAX_CITATIONS, NOT_FOUND_ANSWER, QUOTE_MAX_CHARS, QaSource, SourceKind, clipText, collapse, qaQueryTerms, sourceHeader, sourceMetaLine,
} from './qa-text';

export interface QuestionCitation {
  index: number;
  source: SourceKind;
  documentId: string;
  documentTitle: string;
  chunkId: string | null;
  pageFrom: number | null;
  pageTo: number | null;
  quote: string;
}

export interface VerifiedAnswer {
  status: 'ANSWERED' | 'NOT_FOUND';
  answer: string;
  citations: QuestionCitation[];
  citedDocumentIds: string[];
}

const OVERLAP_MIN = 0.6;
const REFERENCE = /\[([^\]\n]{1,80})\]/g;
const REFERENCE_LIST = /^\s*S\d+(\s*[,;]\s*S\d+)*\s*$/i;

function trimQuote(quote: string): string {
  return collapse(quote).replace(/^[\s"'“”‘’«»….]+|[\s"'“”‘’«»…]+$/g, '');
}

export function locateQuote(sourceText: string, quote: string): string | null {
  const wanted = trimQuote(quote);
  if (wanted.length < 2) return null;
  const needle = foldVietnamese(wanted);
  if (needle.replace(/[^a-z0-9]/g, '').length < 2) return null;
  const text = collapse(sourceText);
  const { folded, origin } = foldWithMap(text);
  const at = folded.indexOf(needle);
  if (at >= 0) return clipText(text.slice(origin[at], origin[at + needle.length]), QUOTE_MAX_CHARS);
  const terms = qaQueryTerms(wanted);
  if (!terms.length) return null;
  const words = new Set(folded.split(/[^a-z0-9]+/).filter(Boolean));
  const present = terms.filter((term) => words.has(term));
  if (present.length < Math.min(2, terms.length) || present.length / terms.length < OVERLAP_MIN) return null;
  return extractSnippet(text, present, QUOTE_MAX_CHARS)?.snippet ?? null;
}

export function stripCopiedHeader(quote: string, source: QaSource): { rest: string | null; stripped: boolean } {
  const text = trimQuote(quote);
  const { folded, origin } = foldWithMap(text);
  const id = foldVietnamese(`[${source.id}]`);
  for (const header of [sourceHeader(source), sourceMetaLine(source)]) {
    const target = foldVietnamese(collapse(header));
    for (const prefix of [`${id} ${target}`, target]) {
      if (!folded.startsWith(prefix)) continue;
      const rest = text.slice(origin[prefix.length]).replace(/^[\s·:.,;\-–—]+/, '');
      return { rest: rest.length >= 2 ? rest : null, stripped: true };
    }
  }
  return { rest: quote, stripped: false };
}

const NEIGHBOR_LABELS = ['(cuoi doan truoc)', '(dau doan sau)'] as const;

function stripNeighborLabel(quote: string): string {
  const text = trimQuote(quote);
  const { folded, origin } = foldWithMap(text);
  for (const label of NEIGHBOR_LABELS) {
    if (!folded.startsWith(label)) continue;
    return text.slice(origin[label.length]).replace(/^[\s….:–—-]+/, '');
  }
  return quote;
}

interface Located { quote: string; chunkId: string | null; pageFrom: number | null; pageTo: number | null }

function inContent(source: QaSource, quote: string): Located | null {
  const clean = stripNeighborLabel(quote);
  const main = locateQuote(source.text, clean);
  if (main) return { quote: main, chunkId: source.chunkId, pageFrom: source.pageFrom, pageTo: source.pageTo };
  for (const neighbor of [source.before, source.after]) {
    if (!neighbor?.text) continue;
    const found = locateQuote(neighbor.text, clean);
    if (found) return { quote: found, chunkId: neighbor.chunkId, pageFrom: neighbor.pageFrom, pageTo: neighbor.pageTo };
  }
  return null;
}

function locateCitation(source: QaSource, quote: string): Located | null {
  const { rest, stripped } = stripCopiedHeader(quote, source);
  const meta = (): Located | null => {
    const found = locateQuote(sourceMetaLine(source), quote);
    return found ? { quote: found, chunkId: source.chunkId, pageFrom: source.pageFrom, pageTo: source.pageTo } : null;
  };
  if (rest === null) return meta();
  if (stripped) return inContent(source, rest);
  return inContent(source, quote) ?? meta();
}

function notFound(): VerifiedAnswer {
  return { status: 'NOT_FOUND', answer: NOT_FOUND_ANSWER, citations: [], citedDocumentIds: [] };
}

function tidy(text: string): string {
  return text
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function verifyAnswer(output: AnswerOutput, sources: readonly QaSource[]): VerifiedAnswer {
  if (!output.found) return notFound();
  const byId = new Map(sources.map((source) => [source.id.toUpperCase(), source]));
  const verified = new Map<string, { source: QaSource; located: Located }>();
  for (const citation of output.citations) {
    const id = citation.source.trim().toUpperCase();
    const source = byId.get(id);
    if (!source || verified.has(id)) continue;
    const located = locateCitation(source, citation.quote);
    if (located) verified.set(id, { source, located });
  }
  if (!verified.size) return notFound();
  const order: string[] = [];
  for (const match of output.answer.matchAll(REFERENCE)) {
    if (!REFERENCE_LIST.test(match[1])) continue;
    for (const part of match[1].split(/[,;]/)) {
      const id = part.trim().toUpperCase();
      if (verified.has(id) && !order.includes(id)) order.push(id);
    }
  }
  for (const id of verified.keys()) if (!order.includes(id)) order.push(id);
  const kept = order.slice(0, MAX_CITATIONS);
  const number = new Map(kept.map((id, index) => [id, index + 1]));
  const answer = tidy(output.answer.replace(REFERENCE, (whole, inner: string) => {
    if (!REFERENCE_LIST.test(inner)) return whole;
    const numbers = [...new Set(inner.split(/[,;]/).map((part) => number.get(part.trim().toUpperCase())).filter((value): value is number => value !== undefined))];
    return numbers.map((value) => `[${value}]`).join('');
  }));
  if (!answer) return notFound();
  const citations = kept.map((id, index): QuestionCitation => {
    const { source, located } = verified.get(id)!;
    return {
      index: index + 1, source: source.kind, documentId: source.documentId, documentTitle: source.documentTitle,
      chunkId: located.chunkId, pageFrom: located.pageFrom, pageTo: located.pageTo, quote: located.quote,
    };
  });
  return { status: 'ANSWERED', answer, citations, citedDocumentIds: [...new Set(citations.map((citation) => citation.documentId))] };
}
