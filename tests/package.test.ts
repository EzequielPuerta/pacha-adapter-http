import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// Vite bundles pacha (it has the `svelte` condition) into a SvelteKit server. An adapter without it is left outside, loads a second copy of
// `@pacha-cms/core`, and `instanceof UniqueViolationError` answers no.
describe('Package', () => {
	it('is bundled with pacha by Vite, as it imports its classes', () => {
		expect(pkg.svelte).toBeDefined();
		for (const [subpath, conditions] of Object.entries(pkg.exports))
			expect(conditions, subpath).toHaveProperty('svelte');
	});
});
