import { ChangeSet } from '@codemirror/state';
import type { TextChange } from '../shared/messages';

/**
 * The webview's half of keeping its document in step with VS Code's copy.
 *
 * It follows the scheme of CodeMirror's collab module, with VS Code as the
 * authority:
 * - at most one batch of local changes is in flight; changes made while it is
 *   unacknowledged wait in `pending` and go out when the acknowledgement comes;
 * - a change from elsewhere (Claude or git writing the file, an undo) arrives
 *   relative to the host's document, which lacks the local changes not yet
 *   acknowledged, so it is mapped over them before it is applied, and they
 *   over it;
 * - an in-flight batch the host refused because such a change landed first is
 *   already rebased by then, and is sent again.
 *
 * Before this, a second batch could leave before the first was acknowledged
 * and carry a stale version, and a change from elsewhere dropped unsent local
 * changes. The host then reloaded the whole document into the editor: the
 * page jumped, the caret went to the top, and the table cell being edited
 * closed with its text lost.
 */
export class SyncClient {
	/** The host's document version that `inflight` (or else `pending`) applies to. */
	version = 0;
	private inflight: ChangeSet | null = null;
	private pending: ChangeSet | null = null;
	private idle: (() => void)[] = [];

	constructor(private readonly send: (baseVersion: number, changes: TextChange[]) => void) {}

	/** A new or reloaded document: nothing local is outstanding. */
	reset(version: number): void {
		this.version = version;
		this.inflight = null;
		this.pending = null;
		this.idle = [];
	}

	/** Local changes made in the editor, waiting to be sent. */
	local(changes: ChangeSet): void {
		this.pending = this.pending ? this.pending.compose(changes) : changes;
	}

	get busy(): boolean {
		return this.inflight !== null;
	}

	/** Sends the pending changes, unless a batch is still unacknowledged. */
	flush(): void {
		if (this.pending?.empty) this.pending = null;
		if (this.inflight || !this.pending) {
			if (!this.inflight && !this.pending) this.runIdle();
			return;
		}
		this.inflight = this.pending;
		this.pending = null;
		this.send(this.version, toTextChanges(this.inflight));
	}

	/** The host applied the in-flight batch; its document is now at `version`. */
	ack(version: number): void {
		this.inflight = null;
		this.version = version;
		this.flush();
	}

	/**
	 * A change from elsewhere, relative to the host's document. Returns it
	 * relative to the editor's document (which also holds the unacknowledged
	 * local changes), and rebases those local changes over it.
	 */
	remote(changes: TextChange[], version: number, editorLength: number): TextChange[] {
		const hostLength = this.inflight ? this.inflight.length : this.pending ? this.pending.length : editorLength;
		let remote = ChangeSet.of(changes, hostLength);
		if (this.inflight) {
			const rebased = this.inflight.map(remote);
			remote = remote.map(this.inflight, true);
			this.inflight = rebased;
		}
		if (this.pending) {
			const rebased = this.pending.map(remote);
			remote = remote.map(this.pending, true);
			this.pending = rebased;
		}
		this.version = version;
		return toTextChanges(remote);
	}

	/**
	 * The host refused the in-flight batch: its document had moved on to
	 * `version`. When every change up to that version has reached this editor,
	 * the batch is already rebased and is sent again; otherwise the caller must
	 * reload the document (returns false).
	 */
	rejected(version: number): boolean {
		if (version !== this.version || !this.inflight) return false;
		const local = this.pending ? this.inflight.compose(this.pending) : this.inflight;
		this.inflight = null;
		this.pending = local;
		this.flush();
		return true;
	}

	/** Runs `fn` once every local change has been acknowledged (now, if none is outstanding). */
	whenSynced(fn: () => void): void {
		this.idle.push(fn);
		this.flush();
	}

	private runIdle(): void {
		const fns = this.idle;
		this.idle = [];
		for (const fn of fns) fn();
	}
}

export function toTextChanges(changes: ChangeSet): TextChange[] {
	const out: TextChange[] = [];
	changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
		out.push({ from: fromA, to: toA, insert: inserted.toString() });
	});
	return out;
}
