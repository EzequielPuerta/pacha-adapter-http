import { describe, expect, it } from 'vitest';
import { trimTrailingSlashes } from '../src/paths.js';

describe('trimTrailingSlashes', () => {
	it('removes every slash at the end and nothing else', () => {
		expect(trimTrailingSlashes('https://api.example.com/pacha')).toBe(
			'https://api.example.com/pacha'
		);
		expect(trimTrailingSlashes('https://api.example.com/pacha/')).toBe(
			'https://api.example.com/pacha'
		);
		expect(trimTrailingSlashes('/api//pacha///')).toBe('/api//pacha');
		expect(trimTrailingSlashes('///')).toBe('');
		expect(trimTrailingSlashes('')).toBe('');
	});

	it('is not slow on a long run of slashes that does not end the string', () => {
		const started = Date.now();
		expect(trimTrailingSlashes('/'.repeat(200_000) + 'x')).toHaveLength(200_001);
		expect(Date.now() - started).toBeLessThan(500);
	});
});
