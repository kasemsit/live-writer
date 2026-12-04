import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as vscode from 'vscode';
import { fake, workspace as fakeWorkspace } from '../../test-support/vscode';

// The extension-host side, against the in-memory `vscode` (src/test-support/vscode.ts).
// External programs (claude, synctex, pdftoppm) are replaced per test.
const proc = vi.hoisted(() => ({
	spawn: null as null | ((cmd: string, args: string[], opts: { cwd?: string }) => unknown),
	execFile: null as null | ((cmd: string, args: string[]) => { err: Error | null; stdout: string }),
}));
vi.mock('node:child_process', () => ({
	spawn: (cmd: string, args: string[], opts: { cwd?: string }) => proc.spawn!(cmd, args, opts),
	execFile: (cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
		const r = proc.execFile!(cmd, args);
		setTimeout(() => cb(r.err, r.stdout), 0);
	},
}));

import { registerContextMenu } from './contextMenu';
import { zoteroLinks } from './zotero';
import { readQuartoProject, stopWatchingQuartoProject, watchQuartoProject } from './quartoProject';
import { migrateSettings } from './migrate';
import { caywUrl, pickCitation } from './cite';
import { openStyleFile, paraphrase, registerRewriteCommandContext, rewrite } from './paraphrase';
import { TexSession } from './tex';
import { showInPdf } from './showInPdf';
import { buildLatex, buildWithRecipe, viewPdf } from './build';
import { registerInverseSearch } from './inverseSearch';

const folder = (path: string) => ({ uri: vscode.Uri.file(path), name: 'ws', index: 0 });
const json = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 403, json: async () => body, text: async () => String(body) });

beforeEach(() => {
	fake.reset();
	vi.unstubAllGlobals();
});
afterEach(() => vi.useRealTimers());

describe('zoteroLinks', () => {
	const doc = vscode.Uri.file('/ws/paper.md');

	it('finds the item by citation key in Zotero’s local API, and its PDF', async () => {
		vi.stubGlobal('fetch', async (url: string) =>
			url.includes('/children')
				? json([{ key: 'WRGRQ66N', data: { itemType: 'attachment', contentType: 'application/pdf' } }])
				: json([{ key: '3FFMRC3X', data: { itemType: 'conferencePaper', citationKey: 'abhijeet2024' } }]),
		);
		expect(await zoteroLinks(doc, 'abhijeet2024')).toEqual({
			pdf: 'zotero://open-pdf/library/items/WRGRQ66N',
			item: 'zotero://select/library/items/3FFMRC3X',
			note: '',
		});
	});

	it('falls back to the keys a vault note records when Zotero does not know the key', async () => {
		workspaceWith('/vault');
		fake.file('/vault/References/@short2023.md', '---\nzotero_key: 4UR8D7SA\npdf_key: GAFX6F8J\n---\n');
		vi.stubGlobal('fetch', async (url: string) => (url.includes('better-bibtex') ? json({ error: { message: 'short2023 not found' } }) : json([])));
		expect(await zoteroLinks(vscode.Uri.file('/vault/Papers/x.md'), 'short2023')).toEqual({
			pdf: 'zotero://open-pdf/library/items/GAFX6F8J',
			item: 'zotero://select/library/items/4UR8D7SA',
			note: '',
		});
	});

	it('says whether Zotero is not running or simply lacks the key', async () => {
		vi.stubGlobal('fetch', async () => {
			throw new Error('ECONNREFUSED');
		});
		expect((await zoteroLinks(doc, 'x2020')).note).toMatch(/not running/);
		vi.stubGlobal('fetch', async () => json([]));
		expect((await zoteroLinks(doc, 'x2020')).note).toBe('x2020 is not in your Zotero library.');
	});
});

function workspaceWith(path: string) {
	fakeWorkspace.workspaceFolders = [folder(path)];
}

describe('Quarto project', () => {
	beforeEach(() => {
		workspaceWith('/ws');
		fake.file('/ws/_quarto.yml', 'lang: th\ncsl: apa.csl\nbibliography: refs.bib\nlanguage:\n  crossref-fig-title: "รูปที่"\n');
		fake.file('/ws/refs.bib', '@misc{chen2015, author = {Chen, Daqing}, title = {Online Retail}, year = {2015}}');
	});

	it('a .qmd takes labels, bibliography, style and language from _quarto.yml', async () => {
		const { project, watched } = await readQuartoProject(fake.document('/ws/ch/a.qmd', '# A', 'quarto') as never);
		expect(project.quarto).toBe(true);
		expect(project.labels['crossref-fig-title']).toBe('รูปที่');
		expect(project.citations?.style).toBe('apa');
		expect(project.citations?.lang).toBe('th');
		expect(Object.keys(project.citations!.bib)).toEqual(['chen2015']);
		expect(watched.map((u) => u.path)).toEqual(['/ws/_quarto.yml', '/ws/refs.bib']);
	});

	it('a Markdown note gets the labels only, and no Pandoc rules', async () => {
		const { project } = await readQuartoProject(fake.document('/ws/notes/n.md', '# N') as never);
		expect(project).toMatchObject({ citations: null, quarto: false });
		expect(project.labels['crossref-fig-title']).toBe('รูปที่');
	});

	it('sends the project again when a watched file changes, and stops when the session closes', async () => {
		vi.useFakeTimers();
		const doc = fake.document('/ws/ch/a.qmd', '# A', 'quarto');
		const session = { getDocument: () => doc } as never;
		const posted: unknown[] = [];
		watchQuartoProject(session, (m) => posted.push(m));
		await vi.waitFor(() => expect(posted).toHaveLength(1));
		fake.file('/ws/refs.bib', '@misc{lee2019, author = {Lee, Ann}, title = {T}, year = {2019}}');
		fake.change('/ws/refs.bib');
		await vi.advanceTimersByTimeAsync(450);
		await vi.waitFor(() => expect(posted).toHaveLength(2));
		expect(Object.keys((posted[1] as { project: { citations: { bib: object } } }).project.citations.bib)).toEqual(['lee2019']);
		stopWatchingQuartoProject(session);
		expect(fake.watchers.filter((w) => !w.disposed)).toHaveLength(0);
		expect(fake.saveListeners).toHaveLength(0);
	});
});

describe('migrateSettings', () => {
	it('copies settings made under the former name, without overwriting new ones', async () => {
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:mdLivePreview.plus.fontFamily`, 'Sarabun');
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:mdLivePreview.plus.textScale`, 1.2);
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.textScale`, 1.45);
		await migrateSettings();
		expect(fake.settings.get(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.fontFamily`)).toBe('Sarabun');
		expect(fake.settings.get(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.textScale`)).toBe(1.45);
	});
});

describe('Live Writer Settings', () => {
	it('opens the Settings editor on this extension, or on its rewrite settings', async () => {
		const context = { subscriptions: [], extension: { id: 'kasemsit.live-writer' } };
		registerContextMenu(context as never, () => true, () => undefined);
		const registered = (vscode.commands as unknown as { registered: Map<string, () => Promise<unknown>> }).registered;
		fake.executed = [];
		await registered.get('liveWriter.plus.openSettings')!();
		await registered.get('liveWriter.plus.openRewriteSettings')!();
		expect(fake.executed).toEqual([
			['workbench.action.openSettings', '@ext:kasemsit.live-writer'],
			['workbench.action.openSettings', '@ext:kasemsit.live-writer rewrite'],
		]);
	});
});

describe('Rewrite Settings', () => {
	const run = async (document: vscode.Uri | undefined) => {
		registerContextMenu({ subscriptions: [], extension: { id: 'kasemsit.live-writer' } } as never, () => true, () => document);
		const registered = (vscode.commands as unknown as { registered: Map<string, () => Promise<unknown>> }).registered;
		await registered.get('liveWriter.plus.openRewriteSettings')!();
	};
	const key = 'liveWriter.plus.rewriteStyleFile';

	it('says which style file the document uses and where it is set, and opens that setting', async () => {
		workspaceWith('/ws');
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:${key}`, 'global.md');
		fake.settings.set(`${vscode.ConfigurationTarget.WorkspaceFolder}:${key}`, 'WRITING_STYLE.md');
		fake.messageChoice = 'Open Setting File';
		await run(vscode.Uri.file('/ws/manuscript/paper.tex'));
		expect(fake.messages).toEqual(['Rewrite with Claude follows WRITING_STYLE.md for paper.tex, set in the settings of the folder ws.']);
		expect(fake.executed.at(-1)).toEqual(['vscode.open', vscode.Uri.file('/ws/.vscode/settings.json')]);
	});

	it('opens the style file itself on request', async () => {
		workspaceWith('/ws');
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:${key}`, 'Voice.md');
		fake.messageChoice = 'Open Style File';
		await run(vscode.Uri.file('/ws/a.md'));
		expect(fake.messages[0]).toMatch(/set in your user settings\.$/);
		expect(fake.executed.at(-1)).toEqual(['vscode.open', vscode.Uri.file('/ws/Voice.md'), vscode.ViewColumn.Beside]);
	});

	it('says nothing without a style file, or without a document', async () => {
		workspaceWith('/ws');
		await run(vscode.Uri.file('/ws/a.md'));
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:${key}`, 'Voice.md');
		await run(undefined);
		expect(fake.messages).toHaveLength(0);
	});
});

describe('Insert Citation from Zotero', () => {
	it('asks Better BibTeX for Pandoc citations, or for \\cite in LaTeX', async () => {
		expect(caywUrl(vscode.Uri.file('/p/a.qmd'))).toMatch(/format=pandoc&brackets=1$/);
		expect(caywUrl(vscode.Uri.file('/p/a.md'))).toMatch(/format=pandoc&brackets=1$/);
		expect(caywUrl(vscode.Uri.file('/p/main.tex'))).toMatch(/format=latex$/);
		vi.stubGlobal('fetch', async () => ({ ok: true, text: async () => '[@a; @b]\n' }));
		expect(await pickCitation(vscode.Uri.file('/p/a.md'))).toBe('[@a; @b]');
	});
});

describe('paraphrase', () => {
	function child(stdout: string, code: number, stderr = '') {
		const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end: vi.fn(), on: vi.fn() }, kill: vi.fn() });
		setTimeout(() => {
			if (stdout) c.stdout.emit('data', stdout);
			if (stderr) c.stderr.emit('data', stderr);
			c.emit('close', code);
		}, 0);
		return c;
	}

	it('runs claude -p with no tools, no session and no user settings, outside any project', async () => {
		let seen: { args: string[]; cwd?: string } | null = null;
		proc.spawn = (_cmd, args, opts) => {
			seen = { args, cwd: opts.cwd };
			return child('Another approach.\n', 0);
		};
		expect(await paraphrase('An alternative.')).toEqual({ text: 'Another approach.', error: '' });
		const { args, cwd } = seen!;
		expect(args.slice(0, 3)).toEqual(['-p', '--tools', '']);
		expect(args).toContain('--no-session-persistence');
		expect(args[args.indexOf('--setting-sources') + 1]).toBe('project');
		expect(cwd).toBe((await import('node:os')).tmpdir());
	});

	it('each mode gives its own instruction, and liveWriter.plus.claudeModel picks the model', async () => {
		let args: string[] = [];
		proc.spawn = (_cmd, a) => {
			args = a;
			return child('แปลแล้ว', 0);
		};
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.claudeModel`, 'sonnet');
		await paraphrase('Text.', 'toThai');
		const prompt = args[args.indexOf('--system-prompt') + 1];
		expect(prompt).toMatch(/^Translate the passage into formal academic Thai\./);
		expect(prompt).toMatch(/citations such as \[@key\]/);
		expect(args.slice(-2)).toEqual(['--model', 'sonnet']);
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.claudeModel`, 'sonnet; rm -rf ~');
		await paraphrase('Text.', 'tighten');
		expect(args).not.toContain('--model');
		expect(args[args.indexOf('--system-prompt') + 1]).toMatch(/^Make the passage shorter/);
	});

	it('follows liveWriter.plus.rewriteStyleFile, read from the workspace folder without its front matter', async () => {
		let args: string[] = [];
		proc.spawn = (_cmd, a) => {
			args = a;
			return child('Done.', 0);
		};
		workspaceWith('/ws');
		fake.file('/ws/style/Voice.md', '---\ntags: [x]\n---\nUse since for causes.\n');
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.rewriteStyleFile`, 'style/Voice.md');
		const result = await rewrite('Text.', 'polish', false, vscode.Uri.file('/ws/notes/a.md'));
		expect(result).toMatchObject({ text: 'Done.', engine: 'Claude (Voice.md)', style: '/ws/style/Voice.md' });
		const prompt = args[args.indexOf('--system-prompt') + 1];
		expect(prompt).toMatch(/^Paraphrase the passage/);
		expect(prompt).toContain('<style_guide>\nUse since for causes.\n</style_guide>');
		expect(prompt).not.toContain('tags:');
	});

	it('opens the style file beside the document, and nothing when none is set', async () => {
		workspaceWith('/ws');
		await openStyleFile(vscode.Uri.file('/ws/notes/a.md'));
		expect(fake.executed).toHaveLength(0);
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.rewriteStyleFile`, 'style/Voice.md');
		await openStyleFile(vscode.Uri.file('/ws/notes/a.md'));
		expect(fake.executed).toEqual([['vscode.open', vscode.Uri.file('/ws/style/Voice.md'), vscode.ViewColumn.Beside]]);
	});

	it('sends nothing when the style file is set but unusable', async () => {
		let calls = 0;
		proc.spawn = () => {
			calls++;
			return child('x', 0);
		};
		workspaceWith('/ws');
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.rewriteStyleFile`, 'missing.md');
		expect((await rewrite('Text.', 'polish')).error).toMatch(/cannot be read/);
		fake.file('/ws/missing.md', 'x'.repeat(20_001));
		expect((await rewrite('Text.', 'polish')).error).toMatch(/too long/);
		fake.file('/ws/missing.md', '---\na: 1\n---\n');
		expect((await rewrite('Text.', 'polish')).error).toMatch(/empty/);
		expect(calls).toBe(0);
	});

	it('reports a failure instead of inserting nothing', async () => {
		proc.spawn = () => child('', 1, 'Not logged in');
		expect(await paraphrase('x')).toEqual({ text: '', error: 'Not logged in' });
	});

	const commands = (value: unknown, label = '') => {
		fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.rewriteCommands`, value);
		if (label) fake.settings.set(`${vscode.ConfigurationTarget.Global}:liveWriter.plus.rewriteCommandLabel`, label);
	};

	it('Rewrite with Command runs the mode\'s command in a shell, the passage on stdin', async () => {
		commands({ polish: 'python3 ~/bin/rewrite.py --style academic' }, 'Matthew');
		const calls: { cmd: string; opts: { shell?: boolean; env?: Record<string, string> } }[] = [];
		let stdin = '';
		proc.spawn = (cmd, opts) => {
			calls.push({ cmd, opts: opts as never });
			const c = child('ข้อความใหม่\n', 0);
			c.stdin.end = vi.fn((t: string) => (stdin = t)) as never;
			return c;
		};
		expect(await rewrite('ข้อความเดิม', 'polish', true)).toEqual({ text: 'ข้อความใหม่', error: '', engine: 'Matthew', note: '' });
		expect(calls).toHaveLength(1);
		expect(calls[0].cmd).toBe('python3 ~/bin/rewrite.py --style academic');
		expect(calls[0].opts.shell).toBe(true);
		expect(calls[0].opts.env?.LIVEWRITER_MODE).toBe('polish');
		expect(stdin).toBe('ข้อความเดิม');
	});

	it('a warning the command prints on stderr reaches the card', async () => {
		commands({ polish: 'rewrite-th' }, 'Matthew');
		proc.spawn = () => child('Short.', 0, '[warning: output is only 20% of the input — check it was not summarised]\n[tokens: prompt=1 completion=1]\n');
		expect(await rewrite('A long passage.', 'polish', true)).toEqual({
			text: 'Short.',
			error: '',
			engine: 'Matthew',
			note: '[warning: output is only 20% of the input — check it was not summarised]',
		});
	});

	it('Rewrite with Claude uses Claude even when the mode has a command', async () => {
		commands({ polish: 'rewrite-th' });
		const seen: string[] = [];
		proc.spawn = (cmd) => {
			seen.push(cmd);
			return child('Better.', 0);
		};
		expect(await rewrite('Text.', 'polish')).toMatchObject({ text: 'Better.', engine: 'Claude', note: '' });
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatch(/claude$/);
	});

	it('Rewrite with Command on a mode with no command says so, and sends nothing to Claude', async () => {
		commands({ polish: 'rewrite-th' });
		const seen: string[] = [];
		proc.spawn = (cmd) => {
			seen.push(cmd);
			return child('Shorter.', 0);
		};
		expect(await rewrite('Longer text.', 'tighten', true)).toEqual({
			text: '',
			error: 'No command is set for this mode (liveWriter.plus.rewriteCommands).',
			engine: 'rewrite command',
			note: '',
		});
		expect(seen).toHaveLength(0);
	});

	it('the Rewrite with Command submenu shows only when a command is set, with only those modes', async () => {
		commands({ polish: 'a', toThai: 'b', tighten: '  ' });
		registerRewriteCommandContext({ subscriptions: [] } as never);
		const set = Object.fromEntries(fake.executed.filter((c) => c[0] === 'setContext').map((c) => [c[1], c[2]]));
		expect(set).toMatchObject({
			'liveWriter.hasRewriteCommand': true,
			'liveWriter.rewriteCommand.polish': true,
			'liveWriter.rewriteCommand.toThai': true,
			'liveWriter.rewriteCommand.tighten': false,
			'liveWriter.rewriteCommand.formal': false,
		});
	});

	it('when the command fails, the card says why, and the passage never goes to Claude', async () => {
		commands({ toThai: 'rewrite-th' }, 'Matthew');
		const seen: string[] = [];
		proc.spawn = (cmd) => {
			seen.push(cmd);
			return child('', 1, '[chunk 1/1]\nerror: token expired or invalid (HTTP 401)\n');
		};
		expect(await rewrite('Text.', 'toThai', true)).toEqual({
			text: '',
			error: 'Matthew failed: error: token expired or invalid (HTTP 401)',
			engine: 'Matthew',
			note: '',
		});
		expect(seen).toEqual(['rewrite-th']);
	});

	it('a command that prints nothing counts as failed', async () => {
		commands({ formal: 'rewrite-th' });
		const seen: string[] = [];
		proc.spawn = (cmd) => {
			seen.push(cmd);
			return child('', 0);
		};
		expect(await rewrite('Text.', 'formal', true)).toEqual({ text: '', error: 'rewrite command failed: it printed nothing', engine: 'rewrite command', note: '' });
		expect(seen).toEqual(['rewrite-th']);
	});
});

describe('TikZ pictures from the last build', () => {
	const SYNCTEX = 'SyncTeX result begin\nOutput:/ws/main.pdf\nPage:8\nx:43\ny:424\nh:43.44\nv:424.53\nW:488.69\nH:239.24\nbefore:\nSyncTeX result end\n';

	function session() {
		workspaceWith('/ws');
		const doc = fake.document('/ws/tikz/arch.tex', '\\begin{tikzpicture}\n\\draw;\n\\end{tikzpicture}', 'latex');
		const s = new TexSession(doc as never, () => undefined, (u) => `webview:${u.path}`, vscode.Uri.file('/cache'));
		return s;
	}

	it('cuts the box SyncTeX gives out of the build’s PDF', async () => {
		fake.file('/ws/main.pdf', '%PDF', 5000);
		fake.file('/ws/tikz/arch.tex', '', 4000);
		const calls: string[][] = [];
		proc.execFile = (cmd, args) => {
			calls.push([cmd, ...args]);
			if (cmd === 'pdftoppm') fake.file(`${args[args.length - 1]}.png`, 'png');
			return { err: null, stdout: cmd === 'synctex' ? SYNCTEX : '' };
		};
		const s = session();
		(s as unknown as { auxFile: vscode.Uri }).auxFile = vscode.Uri.file('/ws/main.aux');
		const picture = await s.resolvePicture([2, 1]);
		expect(picture).toMatchObject({ status: 'image', note: 'main.pdf, p. 8', stale: false });
		expect(picture.src).toMatch(/^webview:\/cache\/tikz-[0-9a-f]{16}\.png$/);
		expect(calls[0].slice(0, 4)).toEqual(['synctex', 'view', '-i', '2:1:/ws/tikz/arch.tex']);
		const crop = calls.find((c) => c[0] === 'pdftoppm')!;
		expect(crop.slice(crop.indexOf('-f'), crop.indexOf('-f') + 4)).toEqual(['-f', '8', '-l', '8']);
	});

	it('says what is missing: a build, or the synctex command', async () => {
		const s = session();
		expect((await s.resolvePicture([2])).status).toBe('missing');
		fake.file('/ws/main.pdf', '%PDF');
		(s as unknown as { auxFile: vscode.Uri }).auxFile = vscode.Uri.file('/ws/main.aux');
		proc.execFile = () => ({ err: Object.assign(new Error('spawn synctex ENOENT'), { code: 'ENOENT' }), stdout: '' });
		expect(await s.resolvePicture([2])).toMatchObject({ status: 'unsupported', note: expect.stringMatching(/synctex/) });
	});

	it('marks a picture the file changed after', async () => {
		fake.file('/ws/main.pdf', '%PDF', 1000);
		fake.file('/ws/tikz/arch.tex', '', 9000);
		proc.execFile = (cmd, args) => {
			if (cmd === 'pdftoppm') fake.file(`${args[args.length - 1]}.png`, 'png');
			return { err: null, stdout: cmd === 'synctex' ? SYNCTEX : '' };
		};
		const s = session();
		(s as unknown as { auxFile: vscode.Uri }).auxFile = vscode.Uri.file('/ws/main.aux');
		expect((await s.resolvePicture([2])).stale).toBe(true);
	});
});

describe('TikZ pictures drawn on their own', () => {
	const PIC = '\\begin{tikzpicture}\n\\draw;\n\\end{tikzpicture}';
	function session() {
		workspaceWith('/ws');
		const doc = fake.document('/ws/fig.tex', PIC, 'latex');
		const s = new TexSession(doc as never, () => undefined, (u) => `webview:${u.path}`, vscode.Uri.file('/cache'));
		(s as unknown as { preamble: string }).preamble = '\\usepackage{tikz}\n\\usetikzlibrary{calc}\n\\usepackage{geometry}';
		return s;
	}

	it('compiles the picture alone when there is no build, once per text', async () => {
		const calls: string[][] = [];
		proc.execFile = (cmd, args) => {
			calls.push([cmd, ...args]);
			if (cmd === 'pdftoppm') fake.file(`${args[args.length - 1]}.png`, 'png');
			return { err: null, stdout: '' };
		};
		const s = session();
		const picture = await s.resolvePicture([2], PIC);
		expect(picture).toMatchObject({ status: 'image', stale: false, note: 'Drawn on its own with pdflatex: no build has it.' });
		expect(picture.src).toMatch(/^webview:\/cache\/tikz-own-[0-9a-f]{16}\.png$/);
		expect(calls.map((c) => c[0])).toEqual(['pdflatex', 'pdftoppm']);
		const tex = [...fake.files.entries()].find(([p]) => p.startsWith('/cache/standalone/') && p.endsWith('.tex'))![1].text;
		expect(tex).toContain('\\usetikzlibrary{calc}');
		expect(tex).not.toContain('geometry');
		expect(tex).toContain(PIC);
		await s.resolvePicture([2], PIC);
		expect(calls).toHaveLength(2);
	});

	it('keeps the older drawing when the compile fails, and says why when there is none', async () => {
		proc.execFile = (cmd) => ({ err: cmd === 'pdflatex' ? new Error('exit 1') : null, stdout: '' });
		const s = session();
		expect(await s.resolvePicture([2], PIC)).toMatchObject({ status: 'missing', note: expect.stringMatching(/pdflatex failed \(log: .*\.log\)/) });
	});

	it('does nothing when the setting is off', async () => {
		await vscode.workspace.getConfiguration('liveWriter.plus').update('tikzCompile', false, vscode.ConfigurationTarget.Global);
		proc.execFile = () => {
			throw new Error('should not run');
		};
		expect((await session().resolvePicture([2], PIC)).status).toBe('missing');
	});
});

describe('Show in PDF', () => {
	it('starts LaTeX Workshop\'s SyncTeX search from the line, then closes the momentary text tab', async () => {
		fake.commandList = ['latex-workshop.synctexto'];
		const doc = fake.document('/ws/sections/intro.tex', 'a\nb\nc', 'latex');
		await showInPdf(doc as never, 3);
		expect(fake.shown[0]).toMatchObject({ path: '/ws/sections/intro.tex', options: { viewColumn: 1, preview: true } });
		expect(fake.executed).toEqual([['latex-workshop.synctexto', 2, '/ws/sections/intro.tex']]);
		expect(fake.tabs).toHaveLength(0);
	});

	it('leaves a text tab the file already had', async () => {
		fake.commandList = ['latex-workshop.synctexto'];
		const doc = fake.document('/ws/a.tex', 'x', 'latex');
		fake.tabs = [{ input: new vscode.TabInputText(doc.uri as never) }];
		await showInPdf(doc as never, 1);
		expect(fake.closed).toHaveLength(0);
		expect(fake.tabs).toHaveLength(1);
	});

	it('says LaTeX Workshop is needed when it is not installed', async () => {
		await showInPdf(fake.document('/ws/a.tex', 'x', 'latex') as never, 1);
		expect(fake.shown).toHaveLength(0);
		expect(fake.warnings[0]).toMatch(/LaTeX Workshop/);
	});
});

describe('building LaTeX from Live Writer', () => {
	const doc = () => fake.document('/ws/paper/main.tex', '\\documentclass{article}', 'latex');
	const recipes = (list: unknown) => fake.settings.set(`${vscode.ConfigurationTarget.Global}:latex-workshop.latex.recipes`, list);

	it('starts LaTeX Workshop\'s build from a momentary text tab, and closes it without waiting for the build', async () => {
		fake.commandList = ['latex-workshop.build'];
		let finish = () => {};
		const execute = vscode.commands.executeCommand;
		const spy = vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
			await (execute as (...a: unknown[]) => Promise<unknown>)(...args);
			if (args[0] === 'latex-workshop.build') await new Promise<void>((resolve) => (finish = resolve));
			return undefined;
		});
		vi.useFakeTimers();
		try {
			const done = buildLatex(doc() as never);
			await vi.advanceTimersByTimeAsync(1000);
			await done;
		} finally {
			vi.useRealTimers();
			spy.mockRestore();
		}
		expect(fake.shown[0]).toMatchObject({ path: '/ws/paper/main.tex', options: { preview: true } });
		expect(fake.executed).toEqual([['latex-workshop.build']]);
		expect(fake.tabs).toHaveLength(0);
		finish();
	});

	it('asks which recipe, from LaTeX Workshop\'s settings, and builds with it', async () => {
		fake.commandList = ['latex-workshop.build'];
		recipes([
			{ name: 'xelatex', tools: ['xelatex'] },
			{ name: 'latexmk', tools: [{ name: 'latexmk' }] },
		]);
		fake.quickPick = 'xelatex';
		await buildWithRecipe(doc() as never);
		expect(fake.quickPickItems).toEqual([
			{ label: 'xelatex', description: 'xelatex' },
			{ label: 'latexmk', description: 'latexmk' },
		]);
		expect(fake.executed).toEqual([['latex-workshop.recipes', 'xelatex']]);
	});

	it('does nothing when no recipe is picked, and warns without LaTeX Workshop', async () => {
		recipes([{ name: 'xelatex' }]);
		await buildWithRecipe(doc() as never);
		expect(fake.executed).toHaveLength(0);
		await buildLatex(doc() as never);
		expect(fake.warnings[0]).toMatch(/LaTeX Workshop/);
		expect(fake.shown).toHaveLength(0);
	});

	it('opens the PDF in LaTeX Workshop\'s viewer', async () => {
		fake.commandList = ['latex-workshop.view'];
		await viewPdf(doc() as never);
		expect(fake.executed).toEqual([['latex-workshop.view']]);
		expect(fake.tabs).toHaveLength(0);
	});
});

describe('inverse search into Live Writer', () => {
	const tex = vscode.Uri.file('/ws/sections/intro.tex');
	const pdfTab = { input: new vscode.TabInputWebview('mainThreadWebview-latex-workshop-pdf') };
	function setup() {
		const reveals: [string, number][] = [];
		registerInverseSearch({ subscriptions: [] } as never, (uri, line) => {
			reveals.push([uri.path, line]);
			return true;
		});
		return reveals;
	}
	const select = (line: number) =>
		fake.selectionListeners.forEach((l) => l({ textEditor: { document: { uri: tex } }, selections: [{ active: { line } }] }));

	it('a Ctrl+click in the PDF viewer shows the line in Live Writer and closes the text tab opened for it', () => {
		const reveals = setup();
		fake.activeTab = pdfTab;
		fake.tabListeners.forEach((l) => l({ opened: [], closed: [], changed: [pdfTab] }));
		const textTab = { input: new vscode.TabInputText(tex) };
		fake.tabs = [textTab];
		fake.activeTab = textTab;
		fake.tabListeners.forEach((l) => l({ opened: [textTab], closed: [], changed: [] }));
		select(41);
		expect(reveals).toEqual([['/ws/sections/intro.tex', 42]]);
		expect(fake.closed).toEqual([[textTab]]);
	});

	it('leaves a text tab that was already open, and ignores ordinary selections', () => {
		const reveals = setup();
		const textTab = { input: new vscode.TabInputText(tex) };
		fake.tabs = [textTab];
		select(3);
		expect(reveals).toHaveLength(0);
		fake.activeTab = pdfTab;
		fake.groupListeners.forEach((l) => l({}));
		select(7);
		expect(reveals).toEqual([['/ws/sections/intro.tex', 8]]);
		expect(fake.closed).toHaveLength(0);
	});
	it('ignores the text tab Live Writer opens for a build started right after a click in the PDF', async () => {
		const reveals = setup();
		fake.activeTab = pdfTab;
		fake.groupListeners.forEach((l) => l({}));
		fake.commandList = ['latex-workshop.view'];
		const execute = vscode.commands.executeCommand;
		const spy = vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (...args: unknown[]) => {
			select(0);
			return (execute as (...a: unknown[]) => Promise<undefined>)(...args);
		});
		try {
			await viewPdf(fake.document(tex.path, 'x', 'latex') as never);
		} finally {
			spy.mockRestore();
		}
		expect(reveals).toHaveLength(0);
	});
});
