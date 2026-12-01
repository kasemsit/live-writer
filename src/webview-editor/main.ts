import { EditorState, Annotation, type Extension } from '@codemirror/state';
import { EditorView, keymap, drawSelection } from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import {
	search,
	closeSearchPanel,
	searchKeymap,
	findNext,
	findPrevious,
	selectNextOccurrence,
} from '@codemirror/search';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from './gfmTableFix';
import { livePreviewPlugin, createLinkClickHandler, setImageBaseUri } from './livePreviewPlugin';
import { codeHighlightExtension, setCodeTokens } from './codeHighlightPlugin';
import { blockDecorationsField } from './blockDecorations';
import { detectFrontmatter } from './frontmatterWidget';
import { headingSpaceInputHandler } from './headingSpacePlugin';
import { backtickInputHandler } from './backtickPairPlugin';
import { toggleEmphasisCommand } from './emphasisShortcuts';
import { createImagePasteHandler } from './imagePasteHandler';
import { postToHost, onHostMessage } from './vscodeApi';
import { setDrawioFilePoster, handleDrawioFileMessage, clearDrawioFileCache } from './drawioFileClient';
import {
	searchRevealExtension,
	markingSearchSelection,
	openSearchPanelFocused,
} from './searchReveal';
import { t } from '../shared/i18n';
import { adaptMarkdownCss } from '../shared/cssAdapter';
import type { EditorLang } from '../shared/messages';
import { featureExtensions, handleFeatureHostMessage } from './features';
import { SyncClient } from './syncClient';
import { setRejectionReporter } from './features/trackChanges';
// The LaTeX Live Preview, built instead of the Markdown editor for a .tex file.
import { texExtensions, texInitialAnchor, handleTexHostMessage } from './features/tex';

const remoteChange = Annotation.define<boolean>();
const FLUSH_DEBOUNCE_MS = 250;

let view: EditorView | undefined;
let lang: EditorLang = 'markdown';
let flushTimer: ReturnType<typeof setTimeout> | undefined;
// At most one batch of edits in flight, external changes rebased over local ones (syncClient.ts).
const sync = new SyncClient((baseVersion, changes) => postToHost({ type: 'edit', baseVersion, changes }));

function flush() {
	flushTimer = undefined;
	sync.flush();
}

function scheduleFlush() {
	if (flushTimer) clearTimeout(flushTimer);
	flushTimer = setTimeout(flush, FLUSH_DEBOUNCE_MS);
}

function flushNow() {
	if (flushTimer) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	flush();
}

/**
 * Undo and redo act on the host's document, so every keystroke before them
 * must have reached it and been acknowledged first; otherwise the host undoes
 * the wrong change.
 */
function afterSync(message: { type: 'undo' } | { type: 'redo' }): boolean {
	if (flushTimer) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	sync.whenSynced(() => postToHost(message));
	return true;
}

// A rejected tracked change is sent at once, and reported only once the undo is
// in the host's document, so the host saves the rejected state before Claude is told.
setRejectionReporter((rejected) => {
	if (flushTimer) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	sync.whenSynced(() => postToHost({ type: 'trackRejected', rejected }));
});

function applyUserCss(css: string) {
	let styleEl = document.getElementById('mlp-user-css') as HTMLStyleElement | null;
	if (!styleEl) {
		styleEl = document.createElement('style');
		styleEl.id = 'mlp-user-css';
		document.head.appendChild(styleEl);
	}
	styleEl.textContent = adaptMarkdownCss(css);
}

function markdownExtensions(): Extension[] {
	const markdownSupport = markdown({ extensions: GFM });
	return [
		markdownSupport,
		// Extend closeBrackets' default pair set (`( [ { ' "`) with the emphasis
		// marks so `*bold/italic*` and `_italic_` also auto-pair and wrap a
		// selection when typed — the same mechanism VS Code and most editors use
		// for quotes. Backtick is deliberately left out here: it's handled by its
		// own `backtickInputHandler` below (see that file for why).
		markdownSupport.language.data.of({ closeBrackets: { brackets: ['(', '[', '{', "'", '"', '*', '_'] } }),
		closeBrackets(),
		headingSpaceInputHandler,
		backtickInputHandler,
		livePreviewPlugin,
		// Wikilinks, callouts, footnotes, completion, selection export.
		...featureExtensions(postToHost),
		blockDecorationsField,
		codeHighlightExtension,
		createImagePasteHandler((atPos, mimeType, dataBase64, needsOwnParagraph) =>
			postToHost({ type: 'pasteImage', atPos, mimeType, dataBase64, needsOwnParagraph }),
		),
	];
}

function createExtensions(): Extension[] {
	return [
		...(lang === 'latex' ? [...texExtensions(postToHost), closeBrackets()] : markdownExtensions()),
		createLinkClickHandler((href) => postToHost({ type: 'openLink', href })),
		// Without this a state keeps only one selection range, so Mod-d's
		// multi-cursor search silently collapses to a single cursor — and the
		// multiple-cursor behaviour Ctrl+B/Ctrl+I already document never had a way
		// to arise. `drawSelection` renders the extra carets, which the browser's
		// native selection cannot show.
		EditorState.allowMultipleSelections.of(true),
		drawSelection(),
		// Search matches the raw Markdown, which is what the file actually holds —
		// so `](url)` and a table's pipes are findable even while the preview
		// hides them. `searchRevealExtension` is what makes a match inside hidden
		// syntax actually show itself; see that file.
		search({ top: true }),
		searchRevealExtension,
		// The panel builds its own labels, so they are localized through
		// CodeMirror's phrases facet rather than by rendering them ourselves.
		EditorState.phrases.of({
			Find: t('search.find'),
			Replace: t('search.replace'),
			next: t('search.next'),
			previous: t('search.previous'),
			all: t('search.all'),
			'match case': t('search.matchCase'),
			regexp: t('search.regexp'),
			'by word': t('search.byWord'),
			replace: t('search.replaceButton'),
			'replace all': t('search.replaceAll'),
			close: t('search.close'),
			'current match': t('search.currentMatch'),
			'Go to line': t('search.gotoLine'),
			go: t('search.go'),
			'on line': t('search.onLine'),
		}),
		keymap.of([
			...closeBracketsKeymap,
			// Bound ahead of the defaults below so Mod-f reaches the panel rather
			// than any other handler, and so each jump can mark its selection as a
			// search match. Replace has no default binding in searchKeymap; VS Code
			// puts it on Mod-Alt-f, and the panel carries both fields either way.
			{ key: 'Mod-f', run: openSearchPanelFocused },
			{ key: 'Mod-Alt-f', run: openSearchPanelFocused },
			{ key: 'F3', run: markingSearchSelection(findNext), shift: markingSearchSelection(findPrevious) },
			{ key: 'Mod-g', run: markingSearchSelection(findNext), shift: markingSearchSelection(findPrevious) },
			{ key: 'Mod-d', run: markingSearchSelection(selectNextOccurrence) },
			// Escape closes the panel; it must not swallow the key when no panel is
			// open, so `closeSearchPanel`'s own false return is passed through.
			{ key: 'Escape', run: closeSearchPanel },
			// While focus is inside the panel the editor's own keymap never sees the
			// key: the panel routes what it receives through the "search-panel"
			// scope, which only these bindings serve. Without them Escape did
			// nothing once the field had focus.
			...searchKeymap.filter((binding) => binding.key === 'Escape'),
			// Flush any not-yet-sent keystrokes before asking the host to undo/redo —
			// otherwise the host's document is missing the latest edits when it acts,
			// undoing the wrong change and leaving the webview's local text duplicated
			// relative to what ends up in the file.
			{ key: 'Mod-z', run: () => afterSync({ type: 'undo' }) },
			{ key: 'Mod-y', run: () => afterSync({ type: 'redo' }) },
			{ key: 'Mod-Shift-z', run: () => afterSync({ type: 'redo' }) },
			{ key: 'Mod-b', run: toggleEmphasisCommand('**') },
			{ key: 'Mod-i', run: toggleEmphasisCommand('*') },
			indentWithTab,
			...defaultKeymap,
		]),
		EditorView.updateListener.of((update) => {
			if (!update.docChanged) return;
			const isRemote = update.transactions.some((tr) => tr.annotation(remoteChange));
			if (isRemote) return;
			sync.local(update.changes);
			scheduleFlush();
		}),
		EditorView.domEventHandlers({
			blur: () => flushNow(),
		}),
		EditorView.lineWrapping,
	];
}

// A fresh EditorState's selection defaults to position 0 — i.e. line 1 — which
// is exactly where a leading frontmatter block's own range starts. Left as-is,
// `cursorTouchesRange` would read that default as "the cursor is touching the
// frontmatter block" and keep it as raw source on every load, never rendering
// the table until the user happened to move the cursor away first. Placing the
// initial selection just past the block (only when one is actually present)
// avoids that without touching the general cursor-reveals-source behavior.
// `fm.to` is the *end of the closing "---" line itself* (correct for the
// decoration range), so it's still on that line — the anchor must go one
// further, past its line break, to actually land outside the block.
function initialStateFor(text: string): EditorState {
	const state = EditorState.create({ doc: text, extensions: createExtensions() });
	// A LaTeX file opens with the caret at its end, so nothing at the top shows as source.
	if (lang === 'latex') return state.update({ selection: { anchor: texInitialAnchor(state) } }).state;
	const fm = detectFrontmatter(state);
	if (!fm) return state;
	const anchor = Math.min(fm.to + 1, state.doc.length);
	return state.update({ selection: { anchor } }).state;
}

function createView(text: string) {
	const root = document.getElementById('mlp-root')!;
	view = new EditorView({
		state: initialStateFor(text),
		parent: root,
	});
}

function resetView(text: string) {
	if (flushTimer) {
		clearTimeout(flushTimer);
		flushTimer = undefined;
	}
	if (!view) {
		createView(text);
		return;
	}
	// The same document reloaded (a resync): keep the reader where they were.
	// A fresh state would put the caret at the top and re-estimate every block's
	// height, which moved the page by hundreds of pixels.
	const { anchor, head } = view.state.selection.main;
	const scroll = view.scrollSnapshot();
	const fresh = initialStateFor(text);
	const clamp = (pos: number) => Math.min(pos, fresh.doc.length);
	const fits = fresh.doc.length >= view.state.doc.length;
	view.setState(fresh);
	// The snapshot names a document position; on a shorter text it may not exist.
	view.dispatch({ selection: { anchor: clamp(anchor), head: clamp(head) }, effects: fits ? scroll : [] });
}

// The drawio file client cannot reach the host on its own (it is imported by
// widget code that has no business acquiring the VS Code API); hand it the
// poster this module already owns.
setDrawioFilePoster((message) => postToHost(message as Parameters<typeof postToHost>[0]));

onHostMessage((received) => {
	let message = received;
	// A change from elsewhere is relative to the host's text, which lacks the
	// local edits not yet acknowledged: map it onto the editor's text first, so
	// every handler below (tracked changes included) sees editor positions.
	if (message.type === 'externalUpdate' && view) {
		message = { ...message, changes: sync.remote(message.changes, message.version, view.state.doc.length) };
	}
	// `drawioFile` replies are routed to whichever widget requested them, not
	// handled by the switch below.
	if (handleDrawioFileMessage(message)) return;
	if (handleTexHostMessage(view, message)) return;
	if (handleFeatureHostMessage(view, message)) return;
	switch (message.type) {
		case 'init':
			sync.reset(message.version);
			lang = message.lang ?? 'markdown';
			setImageBaseUri(message.baseUri);
			applyUserCss(message.css);
			// A re-init means a different document (or the same one reloaded), so
			// files read for the previous one must not be served from cache.
			clearDrawioFileCache();
			resetView(message.text);
			break;
		case 'ackEdit':
			sync.ack(message.version);
			break;
		case 'editRejected':
			// A change from elsewhere reached the host first; ours is rebased and resent.
			if (!sync.rejected(message.version)) postToHost({ type: 'resync' });
			break;
		case 'externalUpdate': {
			if (!view) return;
			// `message.changes` were made relative to the editor's text by onHostMessage below.
			view.dispatch({
				changes: message.changes,
				annotations: remoteChange.of(true),
			});
			break;
		}
		case 'codeTokens':
			view?.dispatch({ effects: setCodeTokens.of(message.blocks), annotations: remoteChange.of(true) });
			break;
		case 'applyCss':
			applyUserCss(message.css);
			break;
		case 'jumpToLine': {
			if (!view) return;
			const { doc } = view.state;
			if (message.line < 1 || message.line > doc.lines) return;
			const pos = doc.line(message.line).from;
			view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
			view.focus();
			break;
		}
		case 'setCursor': {
			if (!view) return;
			const pos = Math.max(0, Math.min(message.pos, view.state.doc.length));
			view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
			break;
		}
	}
});

postToHost({ type: 'ready' });
