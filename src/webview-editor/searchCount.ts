import type { EditorState, Text } from '@codemirror/state';
import type { SearchQuery } from '@codemirror/search';
import { t } from '../shared/i18n';

/**
 * Counting stops here, as VS Code's does, so a one-letter query on a long
 * chapter cannot stall typing: past it the panel says "20000+".
 */
export const MATCH_LIMIT = 20000;

/** Every match of a query in one version of the document. */
export interface MatchList {
	query: SearchQuery;
	doc: Text;
	/** Match start positions, ascending; at most `MATCH_LIMIT`. */
	from: number[];
	to: number[];
	/** True when counting stopped at `MATCH_LIMIT`. */
	capped: boolean;
}

/**
 * Finds the matches with the query's own cursor, so the count agrees with what
 * next/previous and "select all" step through (whole word, case, regexp).
 */
export function listMatches(state: EditorState, query: SearchQuery, limit = MATCH_LIMIT): MatchList {
	const from: number[] = [];
	const to: number[] = [];
	let capped = false;
	if (query.valid) {
		const cursor = query.getCursor(state);
		for (let next = cursor.next(); !next.done; next = cursor.next()) {
			if (from.length >= limit) {
				capped = true;
				break;
			}
			from.push(next.value.from);
			to.push(next.value.to);
		}
	}
	return { query, doc: state.doc, from, to, capped };
}

/** 1-based index of the match the selection is exactly on, or 0 when it is on none. */
export function currentMatch(list: MatchList, selFrom: number, selTo: number): number {
	let lo = 0;
	let hi = list.from.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (list.from[mid] < selFrom) lo = mid + 1;
		else hi = mid;
	}
	// The selection counts only when it covers a match exactly.
	for (let i = lo; i < list.from.length && list.from[i] === selFrom; i++) {
		if (list.to[i] === selTo) return i + 1;
	}
	return 0;
}

/**
 * The counter's text: "3 of 17" on a match, "17 results" elsewhere (the panel
 * does not jump while typing, so the total is what typing shows), "No results",
 * or nothing for an empty query. `short` is the same in figures only ("3/17",
 * "17", "0"), shown when the panel is too narrow for the words.
 */
export function countLabel(list: MatchList, current: number): { long: string; short: string } {
	if (!list.query.search) return { long: '', short: '' };
	const total = list.from.length;
	if (total === 0) return { long: t('search.noResults'), short: '0' };
	const shown = list.capped ? `${MATCH_LIMIT}+` : String(total);
	if (current > 0) return { long: t('search.matchOf', String(current), shown), short: `${current}/${shown}` };
	const long = total === 1 && !list.capped ? t('search.oneResult') : t('search.results', shown);
	return { long, short: shown };
}
