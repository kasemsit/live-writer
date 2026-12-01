import { test, expect } from '@playwright/test';
import { mountEditor, postToWebview } from './harness';

// A long document with a table in the middle, so a reload or redraw would show as a jump.
const para = (i: number) => `Paragraph ${i} with some text that wraps a little on a line in the editor body here.\n\n`;
const TABLE = '| A | B | C |\n| --- | --- | --- |\n' + Array.from({ length: 12 }, (_, i) => `| r${i}a | r${i}b | r${i}c |`).join('\n') + '\n\n';
const DOC = Array.from({ length: 60 }, (_, i) => para(i)).join('') + TABLE + Array.from({ length: 60 }, (_, i) => para(100 + i)).join('');

async function scrollToTable(page: import('@playwright/test').Page) {
	const scroller = page.locator('.cm-scroller');
	const cell = page.locator('[data-mlp-row="6"][data-mlp-col="1"]');
	for (let y = 0; y < 20000 && !(await cell.count()); y += 300) await scroller.evaluate((e, v) => { e.scrollTop = v; }, y);
	await cell.evaluate((e) => e.scrollIntoView({ block: 'center' }));
	await page.waitForTimeout(100);
	return () => scroller.evaluate((e) => e.scrollTop);
}

test('a cell being edited survives a change above the table, and its text goes to the right place', async ({ page }) => {
	await mountEditor(page, DOC);
	await scrollToTable(page);
	const cell = page.locator('[data-mlp-row="6"][data-mlp-col="1"]');
	await cell.click();
	await page.keyboard.type(' typed');
	const inserted = 'New paragraph from Claude.\n\n';
	await postToWebview(page, { type: 'externalUpdate', changes: [{ from: 0, to: 0, insert: inserted }], version: 1 });
	await page.waitForTimeout(100);
	await expect(cell).toHaveClass(/mlp-table-cell-editing/);
	await expect(cell).toBeFocused();
	await expect(cell).toHaveText('r5b typed');
	await page.keyboard.press('Enter');
	await page.waitForTimeout(400);
	const edits = await page.evaluate(() => (window as any).__posted.filter((m: any) => m.type === 'edit'));
	expect(edits).toHaveLength(1);
	expect(edits[0].baseVersion).toBe(1);
	let text = inserted + DOC;
	for (const c of [...edits[0].changes].reverse()) text = text.slice(0, c.from) + c.insert + text.slice(c.to);
	expect(text).toBe(inserted + DOC.replace('| r5a | r5b | r5c |', '| r5a | r5b typed | r5c |'));
});

test('a reload of the same document keeps the page where it was', async ({ page }) => {
	await mountEditor(page, DOC);
	const top = await scrollToTable(page);
	const before = await top();
	expect(before).toBeGreaterThan(1000);
	await postToWebview(page, { type: 'init', text: DOC, version: 3, baseUri: 'https://example.invalid/', css: '', codeTheme: 'dark-plus', lang: 'markdown' });
	await page.waitForTimeout(300);
	expect(Math.abs((await top()) - before)).toBeLessThan(5);
});
