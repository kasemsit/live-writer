import { test, expect } from '@playwright/test';
import { mountEditor, openSearch } from './harness';

const DOC = '# Heading\n\nSome text with a needle in it.\n\n![alt](assets/pic.png)\n';

for (const locale of ['en', 'ja']) {
	for (const width of [1000, 360]) {
		test(`find controls stay on one line in ${locale} at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 700 });
			await mountEditor(page, DOC, locale);
			await openSearch(page);
			const row = page.locator('.mlp-search-row-find');
			const panel = (await page.locator('.cm-search').boundingBox())!;
			const field = (await row.locator('input[name="search"]').boundingBox())!;
			expect(field.width).toBeGreaterThanOrEqual(48);
			for (const control of await row.locator(':scope > input, :scope > button, :scope > label').all()) {
				const box = (await control.boundingBox())!;
				expect(Math.abs(box.y + box.height / 2 - field.y - field.height / 2)).toBeLessThan(2);
				expect(box.x).toBeGreaterThanOrEqual(panel.x);
				expect(box.x + box.width).toBeLessThanOrEqual(panel.x + panel.width);
			}
			await page.locator('.cm-search input[name="search"]').fill('needle');
			// The panel commits its query on keyup, which `fill` does not send.
			await page.locator('.cm-search input[name="search"]').press('End');
			// The match counter fits on the same line too, in either language; a
			// narrow panel shows it in figures only.
			const count = row.locator('.mlp-search-count');
			if (width >= 1000) {
				await expect(count.locator('.mlp-search-count-long')).toBeVisible();
				await expect(count.locator('.mlp-search-count-long')).toHaveText(locale === 'ja' ? '1 件' : '1 result');
				await expect(count.locator('.mlp-search-count-short')).toBeHidden();
			} else {
				await expect(count.locator('.mlp-search-count-short')).toBeVisible();
				await expect(count.locator('.mlp-search-count-short')).toHaveText('1');
				// Still announced in words.
				await expect(count.getByRole('status')).toHaveText(locale === 'ja' ? '1 件' : '1 result');
			}
			const countBox = (await count.boundingBox())!;
			const fieldNow = (await row.locator('input[name="search"]').boundingBox())!;
			expect(Math.abs(countBox.y + countBox.height / 2 - fieldNow.y - fieldNow.height / 2)).toBeLessThan(2);
			expect(countBox.x + countBox.width).toBeLessThanOrEqual(panel.x + panel.width);
			expect(fieldNow.width).toBeGreaterThanOrEqual(48);
			await expect(row.locator('button[name="next"]')).toHaveAccessibleName(locale === 'ja' ? '次へ' : 'next');
			await expect(row.locator('button[name="prev"]')).toHaveAttribute('title', locale === 'ja' ? '前へ' : 'previous');
			await row.locator('button[name="next"]').click();
			await expect(page.locator('.cm-selectionBackground')).not.toHaveCount(0);
			await expect(page.locator('.cm-search input[name="replace"]')).toBeHidden();
			if (locale === 'ja') await page.screenshot({ path: `test-results/search-single-line-${width}.png` });
		});
	}
}

test.describe('find panel', () => {
	test.beforeEach(async ({ page }) => {
		await mountEditor(page, DOC);
	});

	test('Ctrl+F opens it', async ({ page }) => {
		await openSearch(page);
		await expect(page.locator('.cm-search')).toBeVisible();
		await expect(page.locator('.cm-search input[name="search"]')).toBeFocused();
	});

	test('replace is hidden until the chevron is clicked', async ({ page }) => {
		await openSearch(page);
		const replaceField = page.locator('.cm-search input[name="replace"]');
		await expect(replaceField).toBeHidden();
		await page.locator('.mlp-search-toggle').click();
		await expect(replaceField).toBeVisible();
	});

	test('opening replace does not change the panel width', async ({ page }) => {
		await openSearch(page);
		const panel = page.locator('.cm-search');
		const before = (await panel.boundingBox())!.width;
		await page.locator('.mlp-search-toggle').click();
		await expect(page.locator('.cm-search input[name="replace"]')).toBeVisible();
		const after = (await panel.boundingBox())!.width;
		expect(after).toBeCloseTo(before, 0);
	});

	test('replace always starts on its own line', async ({ page }) => {
		await openSearch(page);
		await page.locator('.mlp-search-toggle').click();
		const find = (await page.locator('.mlp-search-row-find').boundingBox())!;
		const replace = (await page.locator('.mlp-search-row-replace').boundingBox())!;
		// The replace row begins below every part of the find row, however the
		// find row itself has wrapped.
		expect(replace.y).toBeGreaterThanOrEqual(find.y + find.height - 1);
	});

	test('rows survive a narrow panel', async ({ page }) => {
		await page.setViewportSize({ width: 420, height: 600 });
		await openSearch(page);
		await page.locator('.mlp-search-toggle').click();
		const panel = (await page.locator('.cm-search').boundingBox())!;
		for (const name of ['search', 'replace']) {
			const field = (await page.locator(`.cm-search input[name="${name}"]`).boundingBox())!;
			// Nothing may hang outside the widget, which is what happened when a row
			// was not allowed to wrap.
			expect(field.x).toBeGreaterThanOrEqual(panel.x - 1);
			expect(field.x + field.width).toBeLessThanOrEqual(panel.x + panel.width + 1);
		}
	});

	test('the toggles are readable, not collapsed glyphs', async ({ page }) => {
		await openSearch(page);
		for (const label of ['Aa', '.*']) {
			const glyph = page.locator('.mlp-search-glyph', { hasText: label }).first();
			await expect(glyph).toBeVisible();
			const box = (await glyph.boundingBox())!;
			expect(box.width).toBeGreaterThan(4);
			expect(box.height).toBeGreaterThan(6);
		}
	});

	test('the close button sits on the panel, vertically centered', async ({ page }) => {
		await openSearch(page);
		await page.locator('.mlp-search-toggle').click();
		const panel = (await page.locator('.cm-search').boundingBox())!;
		const close = (await page.locator('.cm-search button[name="close"]').boundingBox())!;
		const panelMiddle = panel.y + panel.height / 2;
		const closeMiddle = close.y + close.height / 2;
		expect(Math.abs(closeMiddle - panelMiddle)).toBeLessThanOrEqual(2);
	});

	test('the close button renders its glyph, not a mangled escape', async ({ page }) => {
		await openSearch(page);
		const text = await page.locator('.cm-search button[name="close"]').evaluate((el) => {
			const before = getComputedStyle(el, '::before').content;
			return before;
		});
		expect(text).toContain('×');
		expect(text).not.toContain('d7');
	});

	test('shows how many matches there are, and which one is selected', async ({ page }) => {
		await mountEditor(page, 'needle one\n\n| needle | b |\n|---|---|\n| 1 | 2 |\n\nlast needle\n');
		await openSearch(page);
		const count = page.locator('.mlp-search-row-find .mlp-search-count');
		const words = count.locator('.mlp-search-count-long');
		await expect(count).toBeHidden();
		await page.keyboard.type('needle');
		await expect(words).toHaveText('3 results');
		await page.keyboard.press('Enter');
		await expect(words).toHaveText(/^[123] of 3$/);
		const first = await words.textContent();
		await page.keyboard.press('Enter');
		await expect(words).not.toHaveText(first!);
		await expect(words).toHaveText(/^[123] of 3$/);
		await page.keyboard.type('x');
		await expect(words).toHaveText('No results');
		await expect(count).toHaveClass(/mlp-search-none/);
		// The counter sits on the find line, between the field and the arrows.
		const field = (await page.locator('.cm-search input[name="search"]').boundingBox())!;
		const box = (await count.boundingBox())!;
		const next = (await page.locator('.cm-search button[name="next"]').boundingBox())!;
		expect(Math.abs(box.y + box.height / 2 - field.y - field.height / 2)).toBeLessThan(2);
		expect(box.x).toBeGreaterThanOrEqual(field.x + field.width - 1);
		expect(box.x + box.width).toBeLessThanOrEqual(next.x + 1);
	});

	test('the count follows the document', async ({ page }) => {
		await openSearch(page);
		await page.keyboard.type('needle');
		const count = page.locator('.mlp-search-count-long');
		await expect(count).toHaveText('1 result');
		await page.keyboard.press('Escape');
		await page.locator('.cm-content').click();
		await page.keyboard.press('Control+End');
		await page.keyboard.type('\nanother needle');
		await openSearch(page);
		await expect(count).toHaveText(/^(2 results|[12] of 2)$/);
	});

	test('Escape closes it', async ({ page }) => {
		await openSearch(page);
		// Under load the panel can open a moment before its field takes focus; Escape needs the focus.
		await expect(page.locator('.cm-search input[name="search"]')).toBeFocused();
		await page.keyboard.press('Escape');
		await expect(page.locator('.cm-search')).toHaveCount(0);
	});
});
