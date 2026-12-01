import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RejectedChange } from '../../shared/messages';

/**
 * Changes from outside the editor that the user undid (✗ or Reject all in the
 * tracked changes), passed on to Claude Code.
 *
 * Claude only sees the file on disk. Before this, a rejection reached the disk
 * only when VS Code next saved, and Claude was never told: its next Edit
 * failed as "modified since read", it read the file, found its change gone,
 * and wrote it again.
 *
 * Now the document is saved at once (when auto save is on, so a user who saves
 * by hand keeps control), and each rejection is appended to
 * ~/.claude/live-writer-rejections.json, which the hook in plus/hooks/ reads at
 * Claude's next tool call or the user's next prompt. Nothing is written when
 * ~/.claude does not exist (Claude Code is not installed).
 */

const KEEP_MS = 24 * 60 * 60 * 1000;
const KEEP_COUNT = 100;
const MAX_TEXT = 2000;

const dir = () => path.join(os.homedir(), '.claude');
const file = () => path.join(dir(), 'live-writer-rejections.json');

interface Entry extends RejectedChange {
	id: string;
	time: number;
	file: string;
	saved: boolean;
}

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

export async function recordRejections(document: vscode.TextDocument, rejected: RejectedChange[]): Promise<void> {
	if (!rejected.length) return;
	const autoSave = vscode.workspace.getConfiguration('files', document.uri).get<string>('autoSave', 'off');
	if (document.isDirty && autoSave !== 'off') {
		try {
			await document.save();
		} catch {
			// the record below still says whether the file holds the rejection
		}
	}
	if (document.uri.scheme !== 'file' || !fs.existsSync(dir())) return;
	const now = Date.now();
	let entries: Entry[] = [];
	try {
		const old = JSON.parse(await fs.promises.readFile(file(), 'utf8'));
		if (Array.isArray(old)) entries = old.filter((e: Entry) => e && now - e.time < KEEP_MS);
	} catch {
		// no file yet, or unreadable: start over
	}
	for (const [i, r] of rejected.entries()) {
		entries.push({
			id: `${now}-${i}-${Math.random().toString(36).slice(2, 8)}`,
			time: now,
			file: document.uri.fsPath,
			saved: !document.isDirty,
			line: r.line,
			removed: clip(r.removed),
			restored: clip(r.restored),
			context: clip(r.context),
		});
	}
	try {
		const tmp = `${file()}.${process.pid}.tmp`;
		await fs.promises.writeFile(tmp, JSON.stringify(entries.slice(-KEEP_COUNT)));
		await fs.promises.rename(tmp, file());
	} catch {
		// best effort: a failed write only means Claude is not told
	}
}
