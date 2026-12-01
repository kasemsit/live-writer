import { describe, expect, it } from 'vitest';
import { ChangeSet, Text } from '@codemirror/state';
import type { TextChange } from '../shared/messages';
import { SyncClient } from './syncClient';

type ToHost = { type: 'edit'; baseVersion: number; changes: TextChange[] } | { type: 'resync' };
type ToEditor =
	| { type: 'ack'; version: number }
	| { type: 'rejected'; version: number }
	| { type: 'external'; changes: TextChange[]; version: number }
	| { type: 'init'; text: string; version: number };

const doc = (s: string) => Text.of(s.split('\n'));

/** A random change to `text`: an insertion, a deletion or a replacement. */
function randomChange(text: string, rnd: () => number): TextChange {
	const a = Math.floor(rnd() * (text.length + 1));
	const b = Math.min(text.length, a + Math.floor(rnd() * 4));
	const words = ['x', 'yy', '\n', 'ไทย', ''];
	return { from: a, to: rnd() < 0.5 ? a : b, insert: words[Math.floor(rnd() * words.length)] };
}

function mulberry(seed: number): () => number {
	return () => {
		seed |= 0;
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** The host as documentSync.ts behaves, and an editor using SyncClient, with ordered message queues. */
function world(initial: string) {
	const host = { text: initial, version: 1 };
	let editor = initial;
	const toHost: ToHost[] = [];
	const toEditor: ToEditor[] = [];
	const sent: number[] = [];
	let resyncs = 0;
	const client = new SyncClient((baseVersion, changes) => {
		sent.push(baseVersion);
		toHost.push({ type: 'edit', baseVersion, changes });
	});
	client.reset(1);
	return {
		host,
		get editor() {
			return editor;
		},
		client,
		sent,
		get resyncs() {
			return resyncs;
		},
		localEdit(c: TextChange) {
			const cs = ChangeSet.of([c], editor.length);
			editor = cs.apply(doc(editor)).toString();
			client.local(cs);
		},
		externalEdit(c: TextChange) {
			host.text = ChangeSet.of([c], host.text.length).apply(doc(host.text)).toString();
			host.version++;
			toEditor.push({ type: 'external', changes: [c], version: host.version });
		},
		hostStep(): boolean {
			const m = toHost.shift();
			if (!m) return false;
			if (m.type === 'resync') {
				toEditor.push({ type: 'init', text: host.text, version: host.version });
			} else if (m.baseVersion !== host.version) {
				toEditor.push({ type: 'rejected', version: host.version });
			} else {
				host.text = ChangeSet.of(m.changes, host.text.length).apply(doc(host.text)).toString();
				host.version++;
				toEditor.push({ type: 'ack', version: host.version });
			}
			return true;
		},
		editorStep(): boolean {
			const m = toEditor.shift();
			if (!m) return false;
			if (m.type === 'ack') client.ack(m.version);
			else if (m.type === 'rejected') {
				if (!client.rejected(m.version)) {
					resyncs++;
					toHost.push({ type: 'resync' });
				}
			} else if (m.type === 'external') {
				const mapped = client.remote(m.changes, m.version, editor.length);
				editor = ChangeSet.of(mapped, editor.length).apply(doc(editor)).toString();
			} else {
				editor = m.text;
				client.reset(m.version);
			}
			return true;
		},
		drain() {
			for (let i = 0; i < 10000; i++) {
				client.flush();
				if (!this.hostStep() && !this.editorStep()) return;
			}
			throw new Error('did not settle');
		},
	};
}

describe('SyncClient', () => {
	it('keeps a second batch back until the first is acknowledged', () => {
		const w = world('| a | b |\n');
		w.localEdit({ from: 2, to: 3, insert: 'one' });
		w.client.flush();
		w.localEdit({ from: 8, to: 9, insert: 'two' });
		w.client.flush();
		expect(w.sent).toEqual([1]);
		w.drain();
		expect(w.sent).toEqual([1, 2]);
		expect(w.editor).toBe('| one | two |\n');
		expect(w.host.text).toBe(w.editor);
	});

	it('rebases unsent and in-flight edits over a change from elsewhere, without a reload', () => {
		const w = world('alpha\nbeta\n');
		w.localEdit({ from: 6, to: 10, insert: 'BETA' });
		w.client.flush(); // in flight
		w.localEdit({ from: 10, to: 10, insert: '!' }); // pending
		w.externalEdit({ from: 0, to: 0, insert: 'Claude\n' }); // lands on the host first
		w.drain();
		expect(w.resyncs).toBe(0);
		expect(w.editor).toBe('Claude\nalpha\nBETA!\n');
		expect(w.host.text).toBe(w.editor);
	});

	it('runs undo only once every local edit is acknowledged', () => {
		const w = world('abc');
		const order: string[] = [];
		w.localEdit({ from: 3, to: 3, insert: 'd' });
		w.client.whenSynced(() => order.push('undo'));
		expect(order).toEqual([]);
		w.drain();
		expect(order).toEqual(['undo']);
	});

	it('converges under random interleavings of local edits, external edits and delivery', () => {
		for (let seed = 1; seed <= 300; seed++) {
			const rnd = mulberry(seed);
			const w = world('| a | b |\n| c | d |\n');
			for (let step = 0; step < 60; step++) {
				const r = rnd();
				if (r < 0.35) w.localEdit(randomChange(w.editor, rnd));
				else if (r < 0.45) w.externalEdit(randomChange(w.host.text, rnd));
				else if (r < 0.6) w.client.flush();
				else if (r < 0.8) w.hostStep();
				else w.editorStep();
			}
			w.drain();
			expect(w.resyncs, `seed ${seed}`).toBe(0);
			expect(w.editor, `seed ${seed}`).toBe(w.host.text);
		}
	});
});
