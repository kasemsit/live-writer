import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { REWRITE_MODES, rewritePrompt, type RewriteMode } from '../../shared/rewrite';

/**
 * Rewrite with Claude — the selected passage rewritten
 * by Claude Code run headless (`claude -p`), no tools, no session kept, none of
 * the user's settings or hooks, in a temporary folder so no project's
 * CLAUDE.md is read. The webview shows the result to replace or copy.
 *
 * A mode can also have a command of its own (`liveWriter.plus.rewriteCommands`,
 * the *Rewrite with Command* submenu): any program that reads the passage on
 * stdin and writes the rewrite on stdout. If it fails, the card says why; the
 * passage is never sent to Claude instead.
 *
 * `liveWriter.plus.rewriteStyleFile` names a style guide of the author's that
 * Claude follows. If it is set but cannot be used, nothing is sent: a rewrite
 * without the style would pass for one with it.
 */

export interface RewriteResult {
	text: string;
	error: string;
	/** Who wrote `text`: 'Claude', or the command's label. */
	engine: string;
	/** A warning the engine printed while succeeding, e.g. that the output looks summarised. */
	note: string;
	/** The full path of the style file Claude followed, when there was one. */
	style?: string;
}

const COMMAND_TIMEOUT_MS = 300_000;
// The guide travels on the command line, which Windows caps at 32,767 characters.
const MAX_STYLE_CHARS = 20_000;

/** The command configured for `mode`, or null for Claude. */
function commandFor(mode: RewriteMode): string | null {
	const commands = vscode.workspace.getConfiguration('liveWriter').get<Record<string, unknown>>('plus.rewriteCommands', {}) ?? {};
	const command = commands[mode];
	return typeof command === 'string' && command.trim() ? command.trim() : null;
}

function commandLabel(): string {
	return String(vscode.workspace.getConfiguration('liveWriter').get('plus.rewriteCommandLabel', '') ?? '').trim() || 'rewrite command';
}

/**
 * Context keys for the *Rewrite with Command* submenu: shown only when a
 * command is set, and only the modes that have one.
 */
export function registerRewriteCommandContext(context: vscode.ExtensionContext): void {
	const update = () => {
		let any = false;
		for (const mode of Object.keys(REWRITE_MODES) as RewriteMode[]) {
			const has = commandFor(mode) !== null;
			any ||= has;
			void vscode.commands.executeCommand('setContext', `liveWriter.rewriteCommand.${mode}`, has);
		}
		void vscode.commands.executeCommand('setContext', 'liveWriter.hasRewriteCommand', any);
	};
	update();
	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('liveWriter.plus.rewriteCommands')) update();
		}),
	);
}

/** Runs `command` in a shell, the passage on stdin; its stdout, or why it failed. */
export function runRewriteCommand(command: string, text: string, mode: RewriteMode): Promise<{ text: string; error: string; warning: string }> {
	return new Promise((resolve) => {
		const child = spawn(command, { shell: true, cwd: os.homedir(), env: { ...process.env, LIVEWRITER_MODE: mode }, stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		const timer = setTimeout(() => child.kill(), COMMAND_TIMEOUT_MS);
		child.stdout.on('data', (d) => (out += String(d)));
		child.stderr.on('data', (d) => (err += String(d)));
		child.on('error', (e) => {
			clearTimeout(timer);
			resolve({ text: '', error: e.message, warning: '' });
		});
		child.on('close', (code, signal) => {
			clearTimeout(timer);
			const result = out.trim();
			const lines = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
			// A command may succeed and still warn on stderr, e.g. that its output looks summarised.
			const warning = lines.filter((l) => /warning/i.test(l)).join(' ').slice(0, 300);
			if (code === 0 && result) return resolve({ text: result, error: '', warning });
			// The last error-looking line of stderr says most: progress lines come before it.
			const reason = lines.reverse().find((l) => /error|expired|denied|not found|failed|invalid/i.test(l)) ?? lines[0];
			resolve({ text: '', error: (reason ?? (signal ? 'it took too long and was stopped' : code === 0 ? 'it printed nothing' : `it exited with ${code}`)).slice(0, 200), warning: '' });
		});
		child.stdin.on('error', () => undefined);
		child.stdin.end(text);
	});
}

/**
 * The style file set for `document`, or null. A relative path is read from the
 * document's workspace folder.
 */
function styleFileUri(document?: vscode.Uri): vscode.Uri | null {
	const setting = String(vscode.workspace.getConfiguration('liveWriter', document).get('plus.rewriteStyleFile', '') ?? '').trim();
	if (!setting) return null;
	const file = /^~[\\/]/.test(setting) ? path.join(os.homedir(), setting.slice(2)) : setting;
	const folder = (document && vscode.workspace.getWorkspaceFolder(document)) ?? vscode.workspace.workspaceFolders?.[0];
	const base = folder?.uri ?? (document && vscode.Uri.joinPath(document, '..'));
	return path.isAbsolute(file) || !base ? vscode.Uri.file(file) : vscode.Uri.joinPath(base, file.replace(/\\/g, '/'));
}

/** Opens the style file set for `document` beside it (a click on the card's title). */
export async function openStyleFile(document: vscode.Uri): Promise<void> {
	const uri = styleFileUri(document);
	if (uri) await vscode.commands.executeCommand('vscode.open', uri, vscode.ViewColumn.Beside);
}

/**
 * Says which style file Rewrite with Claude follows for `document` and where it
 * is set: the Settings editor opens on the user tab, whose field stays empty
 * when a folder or the workspace sets the file.
 */
export async function reportStyleInUse(document: vscode.Uri): Promise<void> {
	const uri = styleFileUri(document);
	if (!uri) return;
	const set = vscode.workspace.getConfiguration('liveWriter', document).inspect<string>('plus.rewriteStyleFile');
	const folder = vscode.workspace.getWorkspaceFolder(document);
	let where = 'your user settings';
	let command: [string, ...unknown[]] = ['workbench.action.openSettingsJson'];
	if (set?.workspaceFolderValue !== undefined && folder) {
		where = `the settings of the folder ${folder.name}`;
		command = ['vscode.open', vscode.Uri.joinPath(folder.uri, '.vscode', 'settings.json')];
	} else if (set?.workspaceValue !== undefined) {
		where = 'the workspace settings';
		command = ['workbench.action.openWorkspaceSettingsFile'];
	}
	const openStyle = 'Open Style File';
	const openSetting = 'Open Setting File';
	const message = `Rewrite with Claude follows ${path.basename(uri.fsPath)} for ${path.basename(document.fsPath)}, set in ${where}.`;
	const choice = await vscode.window.showInformationMessage(message, openStyle, openSetting);
	if (choice === openStyle) await openStyleFile(document);
	if (choice === openSetting) await vscode.commands.executeCommand(...command);
}

/** The style guide for `document`, without its YAML front matter; null when no file is set. */
async function styleGuide(document?: vscode.Uri): Promise<{ path: string; text: string } | { error: string } | null> {
	const uri = styleFileUri(document);
	if (!uri) return null;
	let text: string;
	try {
		text = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
	} catch {
		return { error: `The style file cannot be read: ${uri.fsPath} (liveWriter.plus.rewriteStyleFile).` };
	}
	text = text.replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, '').trim();
	if (!text) return { error: `The style file is empty: ${uri.fsPath}.` };
	if (text.length > MAX_STYLE_CHARS) return { error: `The style file is too long (${text.length} characters; at most ${MAX_STYLE_CHARS}): ${uri.fsPath}.` };
	return { path: uri.fsPath, text };
}

/**
 * The rewrite for `mode`, by Claude (*Rewrite with Claude*) or by the mode's
 * command (*Rewrite with Command*). Each engine only ever gets the passages
 * sent to it: a command that fails, or is not set, is reported, not replaced.
 */
export async function rewrite(text: string, mode: RewriteMode, useCommand = false, document?: vscode.Uri): Promise<RewriteResult> {
	if (!useCommand) {
		const style = await styleGuide(document);
		if (style && 'error' in style) return { text: '', error: style.error, engine: 'Claude', note: '' };
		const engine = style ? `Claude (${path.basename(style.path)})` : 'Claude';
		return { ...(await paraphrase(text, mode, style?.text)), engine, note: '', style: style?.path };
	}
	// The passage was sent to the command on purpose: when it fails, say why and
	// leave it there. It is never passed on to Claude instead.
	const label = commandLabel();
	const command = commandFor(mode);
	if (!command) return { text: '', error: `No command is set for this mode (liveWriter.plus.rewriteCommands).`, engine: label, note: '' };
	const result = await runRewriteCommand(command, text, mode);
	if (result.text) return { text: result.text, error: '', engine: label, note: result.warning };
	return { text: '', error: `${label} failed: ${result.error}`, engine: label, note: '' };
}

/** The `claude` command: on PATH, else where the installer puts it. */
function claudeCommand(): string {
	return process.env.PATH?.split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, 'claude')))
		? 'claude'
		: path.join(os.homedir(), '.local', 'bin', 'claude');
}

export function paraphrase(text: string, mode: RewriteMode = 'polish', style = ''): Promise<{ text: string; error: string }> {
	return new Promise((resolve) => {
		const args = ['-p', '--tools', '', '--no-session-persistence', '--setting-sources', 'project', '--output-format', 'text', '--system-prompt', rewritePrompt(mode, style)];
		// liveWriter.plus.claudeModel: a model name or alias (sonnet, opus); empty leaves Claude Code's default.
		const model = String(vscode.workspace.getConfiguration('liveWriter').get('plus.claudeModel', '') ?? '').trim();
		if (/^[\w.:-]+$/.test(model)) args.push('--model', model);
		const child = spawn(claudeCommand(), args, { cwd: os.tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		const timer = setTimeout(() => child.kill(), 180_000);
		child.stdout.on('data', (d) => (out += String(d)));
		child.stderr.on('data', (d) => (err += String(d)));
		child.on('error', () => {
			clearTimeout(timer);
			resolve({ text: '', error: 'Claude Code (the claude command) was not found.' });
		});
		child.on('close', (code) => {
			clearTimeout(timer);
			const result = out.trim();
			resolve(code === 0 && result ? { text: result, error: '' } : { text: '', error: (err.trim() || result || `claude exited with ${code}`).slice(0, 300) });
		});
		child.stdin.end(text);
	});
}
