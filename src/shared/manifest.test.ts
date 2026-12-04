import { describe, expect, it } from 'vitest';
import manifest from '../../package.json';

// The right-click menu as package.json declares it, submenus included.
type Item = { command?: string; submenu?: string };
const menus = manifest.contributes.menus as unknown as Record<string, Item[]>;
const declared = new Set(manifest.contributes.commands.map((c) => c.command));
const submenus = new Set(manifest.contributes.submenus.map((s) => s.id));

describe('right-click menu', () => {
	it('names only declared commands and declared, non-empty submenus', () => {
		const check = (name: string) => {
			expect(menus[name]?.length, name).toBeGreaterThan(0);
			for (const item of menus[name]) {
				if (item.command) {
					expect(declared, item.command).toContain(item.command);
					continue;
				}
				expect(submenus, item.submenu).toContain(item.submenu);
				check(item.submenu!);
			}
		};
		check('webview/context');
	});

	it('keeps the top level short', () => {
		expect(menus['webview/context'].length).toBeLessThanOrEqual(13);
	});
});
