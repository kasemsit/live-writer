import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { SearchQuery } from '@codemirror/search';
import { countLabel, currentMatch, listMatches, MATCH_LIMIT } from './searchCount';

const DOC = 'Tooth Y1, tooth y1.\n| Y1 | Y12 |\nY1';

function list(spec: ConstructorParameters<typeof SearchQuery>[0], doc = DOC, limit?: number) {
	return listMatches(EditorState.create({ doc }), new SearchQuery(spec), limit);
}

describe('listMatches', () => {
	it('counts case-insensitively by default', () => {
		expect(list({ search: 'y1' }).from.length).toBe(5);
	});

	it('follows match case', () => {
		expect(list({ search: 'Y1', caseSensitive: true }).from.length).toBe(4);
	});

	it('follows whole word', () => {
		expect(list({ search: 'Y1', wholeWord: true }).from.length).toBe(4);
	});

	it('follows regexp', () => {
		expect(list({ search: 'Y1\\d', regexp: true }).from.length).toBe(1);
	});

	it('finds nothing for an invalid regexp', () => {
		expect(list({ search: '(', regexp: true }).from.length).toBe(0);
	});

	it('stops at the limit and says so', () => {
		const capped = list({ search: 'y' }, DOC, 3);
		expect(capped.from.length).toBe(3);
		expect(capped.capped).toBe(true);
	});
});

describe('currentMatch', () => {
	it('is the 1-based index of the match the selection covers exactly', () => {
		const matches = list({ search: 'y1' });
		expect(currentMatch(matches, matches.from[2], matches.to[2])).toBe(3);
	});

	it('is 0 off a match or on part of one', () => {
		const matches = list({ search: 'y1' });
		expect(currentMatch(matches, 0, 0)).toBe(0);
		expect(currentMatch(matches, matches.from[0], matches.from[0] + 1)).toBe(0);
	});
});

describe('countLabel', () => {
	it('says nothing for an empty query', () => {
		expect(countLabel(list({ search: '' }), 0)).toEqual({ long: '', short: '' });
	});

	it('gives the total off a match and the index on one', () => {
		const matches = list({ search: 'y1' });
		expect(countLabel(matches, 0)).toEqual({ long: '5 results', short: '5' });
		expect(countLabel(matches, 2)).toEqual({ long: '2 of 5', short: '2/5' });
		expect(countLabel(list({ search: 'Y12' }), 0)).toEqual({ long: '1 result', short: '1' });
		expect(countLabel(list({ search: 'zzz' }), 0)).toEqual({ long: 'No results', short: '0' });
	});

	it('marks a capped count', () => {
		const capped = list({ search: 'y' }, DOC, 3);
		expect(countLabel(capped, 0)).toEqual({ long: `${MATCH_LIMIT}+ results`, short: `${MATCH_LIMIT}+` });
	});
});
