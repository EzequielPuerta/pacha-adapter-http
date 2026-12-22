import { spawn } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { collectionConformance } from '@pacha-cms/core/testing';
import { HttpCollection } from '../src/index.js';

/**
 * The same suite every adapter passes, against the Python reference server, which proves the protocol from another language.
 * It needs `uv` and a network the first time (to fetch fastapi and uvicorn), so it only runs when asked:
 *
 *   pnpm test:fastapi                                   starts the reference server itself
 *   PACHA_TEST_FASTAPI_URL=http://host:port/pacha pnpm test   uses a server that is already up (yours, once it has `/__reset`)
 */
const mode = process.env.PACHA_TEST_FASTAPI;
const given = process.env.PACHA_TEST_FASTAPI_URL;

if (!mode && !given) {
	describe.skip('the FastAPI reference server', () =>
		it('runs with `pnpm test:fastapi`', () => expect(true).toBe(true)));
} else {
	const port = 18000 + Math.floor(Math.random() * 1000);
	const root = given ? given.replace(/\/pacha\/?$/, '') : `http://127.0.0.1:${port}`;
	const baseUrl = `${root}/pacha`;
	let server: ReturnType<typeof spawn> | undefined;

	if (!given) {
		server = spawn(
			'uv',
			[
				'run',
				'--quiet',
				'--no-project',
				'--with',
				'fastapi',
				'--with',
				'uvicorn',
				'python',
				'serve.py',
				'--port',
				String(port)
			],
			{
				cwd: new URL('../reference/fastapi', import.meta.url).pathname,
				stdio: ['ignore', 'inherit', 'inherit']
			}
		);
		for (let attempt = 0; attempt < 240; attempt++) {
			if (
				await fetch(`${root}/__health`).then(
					(r) => r.ok,
					() => false
				)
			)
				break;
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
	}
	afterAll(() => void server?.kill());

	collectionConformance('FastAPI reference server', async (options) => {
		await fetch(`${root}/__reset`, { method: 'POST' });
		return { store: new HttpCollection({ baseUrl }, 'items', options) };
	});
}
