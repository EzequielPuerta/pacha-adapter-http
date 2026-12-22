import {
	entityFromStored,
	entityToStored,
	SchemaError,
	UniqueViolationError
} from '@pacha-cms/core/collections';
import type { Collection, CollectionFactory, EntitySchema } from '@pacha-cms/core/collections';
import { entityFromWire, entityToWire, schemaFromWire, whereFromWire } from './protocol.js';
import { trimTrailingSlashes } from './paths.js';
import type { WireDeclaration, WireEntity, WireQuery } from './protocol.js';

export interface ServeOptions {
	/** The part of the URL before the collection name, if the handler is mounted under a prefix: `/api/pacha`. @default '' */
	basePath?: string;
	/** Say who may use it. Return `false` for a 401 (or throw a `Response` of your own). Without it the endpoint is open: do not expose it that way. */
	authorize?: (request: Request) => boolean | Promise<boolean>;
	/** Called with whatever the storage threw that is not a failure of the request itself, so you can log it: the client only gets a generic 500, never the message. @default console.error */
	onError?: (error: unknown, request: Request) => void;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const json = (status: number, body?: unknown) =>
	new Response(body === undefined ? null : JSON.stringify(body), {
		status,
		headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }
	});

/**
 * Exposes collections to `httpCollections` clients: a standard `(Request) => Response` that works in a SvelteKit `+server.ts`, in Hono,
 * in Express through an adapter, or anywhere `fetch` objects exist. Whatever factory you give it keeps the data (memory, SQLite, Mongo…).
 *
 *   // src/routes/api/pacha/[...path]/+server.ts
 *   const handle = serveCollections(sqliteCollections(db), { authorize: (request) => request.headers.get('authorization') === `Bearer ${token}` });
 *   export const GET = ({ request }) => handle(request); // …and POST, PUT, DELETE
 */
export function serveCollections(
	collections: CollectionFactory,
	options: ServeOptions = {}
): (request: Request) => Promise<Response> {
	const base = trimTrailingSlashes(options.basePath ?? '');
	const declared = new Map<
		string,
		{ collection: Collection<{ id: string }>; schema: EntitySchema; key: string }
	>();

	async function handle(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (!url.pathname.startsWith(base)) return json(404, { error: 'not-found' });
		const parts = url.pathname
			.slice(base.length)
			.split('/')
			.filter(Boolean)
			.map(decodeURIComponent);
		const [name, second] = parts;
		if (!name || !NAME.test(name) || parts.length > 2) return json(404, { error: 'not-found' });
		const method = request.method.toUpperCase();

		if (parts.length === 1 && method === 'PUT') {
			const declaration = (await readJson(request)) as WireDeclaration;
			// The declaration is the schema as the client stores it, its key under whatever name the client's host chose. Here the
			// collection is asked for with `id`, and told what to call the key in its own storage.
			const schema = schemaFromWire(declaration.schema);
			const key = declaration.key ?? 'id';
			const renamed = (path: string) => (path === key ? 'id' : path);
			const entitySchema = Object.fromEntries(
				Object.entries(schema).map(([field, def]) => [renamed(field), def])
			) as EntitySchema;
			const indexes = (declaration.indexes ?? []).map((index) => ({
				...index,
				fields: index.fields.map(renamed)
			}));
			declared.set(name, {
				collection: collections(name, {
					schema: entitySchema,
					indexes,
					...(key !== 'id' && { key })
				}) as Collection<{ id: string }>,
				schema,
				key
			});
			return json(204);
		}

		const entry = declared.get(name);
		if (!entry)
			return json(404, {
				error: 'unknown-collection',
				message: `Declare the collection first: PUT /${name}`
			});
		const { collection, schema, key } = entry;
		const toEntity = (wire: WireEntity) =>
			entityFromStored<{ id: string }>(entityFromWire<Record<string, unknown>>(schema, wire), key);
		const toWire = (entity: { id: string }) => entityToWire(schema, entityToStored(entity, key));
		const userPath = (path: string) => (path === key ? 'id' : path);

		if (parts.length === 1 && method === 'POST') {
			await collection.insert(toEntity((await readJson(request)) as WireEntity));
			return json(201);
		}
		if (parts.length === 2 && second === 'query' && method === 'POST') {
			const query = (await readJson(request)) as WireQuery;
			const where = whereFromWire(schema, query.where);
			const items = await collection.find({
				where:
					where &&
					Object.fromEntries(
						Object.entries(where).map(([path, condition]) => [userPath(path), condition])
					),
				orderBy: query.orderBy && { ...query.orderBy, field: userPath(query.orderBy.field) },
				limit: query.limit
			});
			return json(200, { items: items.map(toWire) });
		}
		if (parts.length === 2 && second === 'count' && method === 'POST') {
			const { where } = (await readJson(request)) as { where?: Record<string, unknown> };
			const filter = whereFromWire(schema, where);
			return json(200, {
				count: await collection.count(
					filter &&
						Object.fromEntries(
							Object.entries(filter).map(([path, condition]) => [userPath(path), condition])
						)
				)
			});
		}
		if (parts.length === 2 && method === 'GET') {
			const item = await collection.get(second);
			return item ? json(200, toWire(item)) : json(404, { error: 'not-found' });
		}
		if (parts.length === 2 && method === 'PUT') {
			await collection.put(
				toEntity({ ...((await readJson(request)) as WireEntity), [key]: second })
			);
			return json(204);
		}
		if (parts.length === 2 && method === 'DELETE')
			return (await collection.remove(second)) ? json(204) : json(404, { error: 'not-found' });
		return json(405, { error: 'method-not-allowed' });
	}

	return async (request) => {
		try {
			if (options.authorize && !(await options.authorize(request)))
				return json(401, { error: 'unauthorized' });
			return await handle(request);
		} catch (error) {
			if (error instanceof Response) return error;
			if (error instanceof UniqueViolationError)
				return json(409, { error: 'unique', message: error.message });
			if (error instanceof SchemaError)
				return json(422, { error: 'schema', message: error.message });
			if (error instanceof BadRequest)
				return json(400, { error: 'bad-request', message: error.message });
			(options.onError ?? ((reason) => console.error(reason)))(error, request);
			return json(500, { error: 'storage', message: 'Internal server error' });
		}
	};
}

class BadRequest extends Error {}

async function readJson(request: Request): Promise<unknown> {
	try {
		return await request.json();
	} catch {
		throw new BadRequest('The body is not valid JSON');
	}
}
