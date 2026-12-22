import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
	datetime,
	defineSchema,
	SchemaError,
	StorageError,
	text,
	UniqueViolationError
} from '@pacha-cms/core/collections';
import type { CollectionFactory } from '@pacha-cms/core/collections';
import { memoryCollections } from '@pacha-cms/core/collections/memory';
import { collectionConformance } from '@pacha-cms/core/testing';
import { sqliteCollections } from '@pacha-cms/adapter-sqlite';
import { HttpCollection, HttpError, httpCollections } from '../src/index.js';
import type { HttpOptions } from '../src/index.js';
import { serveCollections } from '../src/serve.js';
import type { ServeOptions } from '../src/serve.js';

/** A network made of nothing: the request goes straight into the handler. */
const link =
	(
		handler: (request: Request) => Promise<Response>,
		log?: Array<{ method: string; url: string; headers: Headers; body: string }>
	) =>
	async (url: string, init: RequestInit) => {
		const request = new Request(url, init);
		log?.push({
			method: request.method,
			url,
			headers: request.headers,
			body: await request.clone().text()
		});
		return handler(request);
	};

const engines: Record<string, () => CollectionFactory> = {
	memory: () => memoryCollections(),
	sqlite: () => sqliteCollections(new DatabaseSync(':memory:'))
};

// The same suite every other adapter passes, with the data in another "service" (here, a handler in the same process).
for (const [engine, make] of Object.entries(engines)) {
	collectionConformance(`http over ${engine}`, (options) => ({
		store: new HttpCollection(
			{
				baseUrl: 'http://pacha.test/api',
				fetch: link(serveCollections(make(), { basePath: '/api' }))
			},
			'items',
			options
		)
	}));
}

const schema = defineSchema({
	id: text(),
	title: text({ optional: true }),
	at: datetime({ optional: true })
});
type Row = { id: string; title?: string; at?: Date };
const service = (over: ServeOptions = {}) => serveCollections(memoryCollections(), over);
const client = (
	handler: (request: Request) => Promise<Response>,
	over: Partial<HttpOptions> = {}
) =>
	new HttpCollection<Row>(
		{ baseUrl: 'http://pacha.test', fetch: link(handler), ...over },
		'items',
		{ schema, indexes: [{ fields: ['title'], unique: true }] }
	);

describe('the client', () => {
	it('declares the collection once, before the first operation, with its schema and indexes', async () => {
		const log: Array<{ method: string; url: string; headers: Headers; body: string }> = [];
		const c = new HttpCollection<Row>(
			{ baseUrl: 'http://pacha.test/', fetch: link(service(), log) },
			'items',
			{ schema, indexes: [{ fields: ['title'], unique: true }] }
		);
		await c.put({ id: 'a', title: 'x' });
		await c.get('a');
		await c.count();
		expect(log.map((r) => `${r.method} ${r.url}`)).toEqual([
			'PUT http://pacha.test/items',
			'PUT http://pacha.test/items/a',
			'GET http://pacha.test/items/a',
			'POST http://pacha.test/items/count'
		]);
		expect(JSON.parse(log[0].body)).toEqual({
			schema: {
				id: { kind: 'text', optional: false, nullable: false },
				title: { kind: 'text', optional: true, nullable: false },
				at: { kind: 'datetime', optional: true, nullable: false }
			},
			indexes: [{ fields: ['title'], unique: true }]
		});
	});

	it('sends dates as ISO text and gives Dates back, sending ids safely', async () => {
		const log: Array<{ method: string; url: string; headers: Headers; body: string }> = [];
		const c = new HttpCollection<Row>(
			{ baseUrl: 'http://pacha.test', fetch: link(service(), log) },
			'items',
			{ schema }
		);
		const at = new Date('2026-12-05T10:00:00.123Z');
		await c.put({ id: 'a/b c?', at });
		expect(log.find((r) => r.method === 'PUT' && r.url.includes('/items/'))).toMatchObject({
			url: 'http://pacha.test/items/a%2Fb%20c%3F',
			body: '{"id":"a/b c?","at":"2026-12-05T10:00:00.123Z"}'
		});
		expect((await c.get('a/b c?'))!.at).toEqual(at);
		expect(
			(await c.find({ where: { at: { gte: new Date('2026-12-01') } } })).map((r) => r.id)
		).toEqual(['a/b c?']);
	});

	it('sends the headers you give it, fresh for every request when it is a function', async () => {
		const log: Array<{ method: string; url: string; headers: Headers; body: string }> = [];
		let n = 0;
		const c = client(service(), {
			fetch: link(service(), log),
			headers: async () => ({ Authorization: `Bearer token-${++n}` })
		});
		await c.put({ id: 'a', title: 'x' });
		await c.get('a');
		expect(log.map((r) => r.headers.get('authorization'))).toEqual([
			'Bearer token-1',
			'Bearer token-2',
			'Bearer token-3'
		]);
		expect(log[1].headers.get('content-type')).toBe('application/json');
	});

	it('turns the answers of the service into the errors every adapter raises', async () => {
		const c = client(service());
		await c.insert({ id: 'a', title: 'one' });
		await expect(c.insert({ id: 'a', title: 'two' })).rejects.toBeInstanceOf(UniqueViolationError);
		await expect(c.put({ id: 'b', title: 'one' })).rejects.toBeInstanceOf(UniqueViolationError);
		await expect(c.put({ id: 'c', extra: 1 } as never)).rejects.toBeInstanceOf(SchemaError); // before it leaves
		await expect(c.find({ where: { nope: 1 } })).rejects.toBeInstanceOf(SchemaError);
		expect(await c.get('missing')).toBeNull();
		expect(await c.remove('missing')).toBe(false);
	});

	it('refuses what the service refuses, as a SchemaError, when another client sent something the schema does not allow', async () => {
		const handler = service();
		await handler(
			new Request('http://pacha.test/items', {
				method: 'PUT',
				body: JSON.stringify({
					schema: { id: { kind: 'text', optional: false, nullable: false } },
					indexes: []
				})
			})
		);
		const response = await handler(
			new Request('http://pacha.test/items', {
				method: 'POST',
				body: JSON.stringify({ id: 'a', nope: 1 })
			})
		);
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({
			error: 'schema',
			message: expect.stringContaining('unknown field "nope"')
		});
	});

	it('wraps a failure of the service, or of the network, in a StorageError that keeps the cause', async () => {
		const broken = new HttpCollection<Row>(
			{
				baseUrl: 'http://pacha.test',
				fetch: async () =>
					new Response(JSON.stringify({ error: 'storage', message: 'disk full' }), { status: 500 })
			},
			'items',
			{ schema }
		);
		const error = await broken.get('a').catch((e) => e);
		expect(error).toBeInstanceOf(StorageError);
		expect(error.cause).toBeInstanceOf(HttpError);
		expect(error.cause).toMatchObject({ status: 500, body: { message: 'disk full' } });
		expect(error.message).toContain('disk full');

		const offline = new HttpCollection<Row>(
			{
				baseUrl: 'http://pacha.test',
				fetch: async () => {
					throw new TypeError('fetch failed');
				}
			},
			'items',
			{ schema }
		);
		const down = await offline.get('a').catch((e) => e);
		expect(down).toBeInstanceOf(StorageError);
		expect(down.cause).toBeInstanceOf(TypeError);
	});

	it('does not wait forever', async () => {
		const slow = new HttpCollection<Row>(
			{
				baseUrl: 'http://pacha.test',
				timeoutMs: 20,
				fetch: (_url, init) =>
					new Promise((_resolve, reject) =>
						init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
					)
			},
			'items',
			{ schema }
		);
		const error = await slow.get('a').catch((e) => e);
		expect(error).toBeInstanceOf(StorageError);
		expect((error.cause as Error).name).toBe('TimeoutError');
	});

	it('declares the collection again, once, when the service forgot it (it restarted)', async () => {
		let handler = service();
		const c = new HttpCollection<Row>(
			{ baseUrl: 'http://pacha.test', fetch: (url, init) => handler(new Request(url, init)) },
			'items',
			{ schema }
		);
		await c.put({ id: 'a', title: 'x' });
		handler = service(); // a new process with nothing in memory
		await c.put({ id: 'b', title: 'y' });
		expect((await c.find()).map((r) => r.id)).toEqual(['b']);
	});

	it('retries the declaration next time when it failed, and waits for `ready` before anything', async () => {
		const events: string[] = [];
		let up = false;
		const handler = service();
		const c = new HttpCollection<Row>(
			{
				baseUrl: 'http://pacha.test',
				ready: async () => void events.push('ready'),
				fetch: async (url, init) =>
					up ? handler(new Request(url, init)) : Promise.reject(new TypeError('connection refused'))
			},
			'items',
			{ schema }
		);
		await expect(c.get('a')).rejects.toBeInstanceOf(StorageError);
		up = true;
		expect(await c.get('a')).toBeNull();
		expect(events).toEqual(['ready', 'ready']);
	});

	it('is a factory that hands out collections named as asked', async () => {
		const log: string[] = [];
		const factory = httpCollections({
			baseUrl: 'http://pacha.test',
			fetch: async (url) => (
				log.push(url),
				service()(
					new Request(url, {
						method: 'PUT',
						body: '{"schema":{"id":{"kind":"text","optional":false,"nullable":false}}}'
					})
				)
			)
		});
		const c = factory('khipu_charts', { schema });
		await c.count().catch(() => undefined);
		expect(log[0]).toBe('http://pacha.test/khipu_charts');
		expect(() => factory('not valid!', { schema })).toThrow(/Invalid collection name/);
	});
});

describe('a key the host called something else', () => {
	it('is told to the service, which gets the entities with the key under that name, and the paths carry its value', async () => {
		const log: Array<{ method: string; url: string; headers: Headers; body: string }> = [];
		const c = new HttpCollection<Row>(
			{ baseUrl: 'http://pacha.test', fetch: link(service(), log) },
			'items',
			{ schema, key: 'codigo', indexes: [{ fields: ['id'], unique: false }] }
		);
		await c.put({ id: 'a', title: 'A' });
		await c.find({ where: { id: 'a' }, orderBy: { field: 'id' } });
		const declaration = JSON.parse(log[0].body);
		expect(declaration.key).toBe('codigo');
		expect(Object.keys(declaration.schema)).toEqual(['codigo', 'title', 'at']);
		expect(declaration.indexes).toEqual([{ fields: ['codigo'], unique: false }]);
		expect(log[1]).toMatchObject({ method: 'PUT', url: 'http://pacha.test/items/a' });
		expect(JSON.parse(log[1].body)).toEqual({ codigo: 'a', title: 'A' });
		expect(JSON.parse(log[2].body)).toEqual({
			where: { codigo: 'a' },
			orderBy: { field: 'codigo' }
		});
	});

	it('says nothing about it when the key is the usual one', async () => {
		const log: Array<{ method: string; url: string; headers: Headers; body: string }> = [];
		await new HttpCollection<Row>(
			{ baseUrl: 'http://pacha.test', fetch: link(service(), log) },
			'items',
			{ schema }
		).count();
		expect(JSON.parse(log[0].body)).not.toHaveProperty('key');
	});
});

describe('the server side', () => {
	const send = (
		handler: (r: Request) => Promise<Response>,
		method: string,
		path: string,
		body?: unknown,
		headers: Record<string, string> = {}
	) =>
		handler(
			new Request(`http://pacha.test${path}`, {
				method,
				body:
					body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
				headers
			})
		);
	const declaration = {
		schema: { id: { kind: 'text', optional: false, nullable: false } },
		indexes: []
	};

	it('only answers to someone `authorize` lets in', async () => {
		const handler = service({
			authorize: (request) => request.headers.get('authorization') === 'Bearer secret'
		});
		expect((await send(handler, 'PUT', '/items', declaration)).status).toBe(401);
		expect(
			(await send(handler, 'PUT', '/items', declaration, { authorization: 'Bearer secret' })).status
		).toBe(204);
	});

	it('works under a prefix, and answers the paths and bodies it does not understand', async () => {
		const handler = service({ basePath: '/api/pacha/' });
		expect((await send(handler, 'PUT', '/api/pacha/items', declaration)).status).toBe(204);
		expect((await send(handler, 'GET', '/items/a')).status).toBe(404);
		expect((await send(handler, 'GET', '/api/pacha/not valid!/a')).status).toBe(404);
		expect((await send(handler, 'GET', '/api/pacha/other/a')).status).toBe(404);
		expect((await send(handler, 'GET', '/api/pacha/items/a/extra')).status).toBe(404);
		expect((await send(handler, 'PATCH', '/api/pacha/items/a')).status).toBe(405);
		expect((await send(handler, 'POST', '/api/pacha/items', '{not json')).status).toBe(400);
	});

	it('says a collection is unknown until it is declared, so the client can declare it', async () => {
		const response = await send(service(), 'GET', '/items/a');
		expect(response.status).toBe(404);
		expect(await response.json()).toMatchObject({ error: 'unknown-collection' });
	});

	it('reports a failure of its own database as a 500 without the reason, and hands the reason to onError', async () => {
		const failing: CollectionFactory = (name, options) => {
			const real = memoryCollections()(name, options);
			return new Proxy(real, {
				get: (t, p) =>
					p === 'get'
						? () => Promise.reject(new Error('the database is on fire'))
						: Reflect.get(t, p)
			});
		};
		const seen: unknown[] = [];
		const handler = serveCollections(failing, { onError: (error) => seen.push(error) });
		await send(handler, 'PUT', '/items', declaration);
		const response = await send(handler, 'GET', '/items/a');
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: 'storage', message: 'Internal server error' });
		expect(seen).toEqual([new Error('the database is on fire')]);
	});
});

vi.setConfig({ testTimeout: 20_000 });
