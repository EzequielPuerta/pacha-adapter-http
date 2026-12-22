import { trimTrailingSlashes } from './paths.js';
import {
	BaseCollection,
	parseWhere,
	SchemaError,
	UniqueViolationError
} from '@pacha-cms/core/collections';
import type {
	CollectionFactory,
	CollectionOptions,
	EntitySchema,
	IndexDef,
	Infer,
	Query
} from '@pacha-cms/core/collections';
import { entityFromWire, entityToWire, schemaToWire, whereToWire } from './protocol.js';
import type { WireEntity, WireQuery } from './protocol.js';

export { PROTOCOL_VERSION } from './protocol.js';

export interface HttpOptions {
	/** Where the service lives, up to the prefix of the collections: `https://api.example.com/pacha`. A trailing slash is fine. */
	baseUrl: string;
	/**
	 * Headers sent with every request, for authentication: an object, or a function (sync or async) called for each request, so a
	 * token can be refreshed. `{ Authorization: 'Bearer …' }`, say.
	 */
	headers?:
		Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
	/** What makes the requests. @default the global `fetch` */
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
	/** Milliseconds to wait for an answer before the request fails. @default 10000 */
	timeoutMs?: number;
	/** Awaited before every operation. */
	ready?: () => Promise<unknown>;
}

type Connection = Required<Pick<HttpOptions, 'baseUrl' | 'timeoutMs'>> &
	Pick<HttpOptions, 'headers' | 'ready'> & { fetch: NonNullable<HttpOptions['fetch']> };

/** A failure of the service: a status that is not one the protocol gives a meaning to. It reaches the caller wrapped in a `StorageError`. */
export class HttpError extends Error {
	constructor(
		readonly status: number,
		readonly body: unknown,
		message: string
	) {
		super(message);
		this.name = 'HttpError';
	}
}

/**
 * A collection whose database is another service that speaks pacha's collection protocol over HTTP (see `protocol.ts`, or the README).
 * Everything the contract promises still holds on the client: writes are checked against the schema before they leave, and a
 * unique violation, a schema error or a failure of the service come back as the same errors every adapter raises.
 */
export class HttpCollection<T extends { id: string }> extends BaseCollection<T> {
	readonly #connection: Connection;
	readonly #path: string;
	readonly #declaration: {
		schema: ReturnType<typeof schemaToWire>;
		indexes: IndexDef[];
		key?: string;
	};
	#declared?: Promise<void>;

	constructor(connection: HttpOptions, name: string, options: CollectionOptions) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid collection name: ${name}`);
		super(name, options.schema, connection.ready, options.key);
		this.#connection = {
			timeoutMs: 10_000,
			fetch: (url, init) => fetch(url, init),
			...connection,
			baseUrl: trimTrailingSlashes(connection.baseUrl)
		};
		this.#path = `${this.#connection.baseUrl}/${name}`;
		// What leaves is the schema as stored: the key under the name the host chose, which the service is told.
		this.#declaration = {
			schema: schemaToWire(this.schema),
			indexes: this.storedIndexes(options),
			...(this.keyField !== 'id' && { key: this.keyField })
		};
	}

	protected async doGet(id: string) {
		const response = await this.#call('GET', `/${encodeURIComponent(id)}`);
		if (response.status === 404) return null;
		return entityFromWire<T>(this.schema, (await this.#ok(response)) as WireEntity);
	}

	protected async doPut(entity: T) {
		await this.#ok(
			await this.#call(
				'PUT',
				`/${encodeURIComponent((entity as Record<string, string>)[this.keyField])}`,
				entityToWire(this.schema, entity)
			)
		);
	}

	protected async doInsert(entity: T) {
		await this.#ok(await this.#call('POST', '', entityToWire(this.schema, entity)));
	}

	protected async doRemove(id: string) {
		const response = await this.#call('DELETE', `/${encodeURIComponent(id)}`);
		if (response.status === 404) return false;
		await this.#ok(response);
		return true;
	}

	protected async doFind(query: Query) {
		parseWhere(this.schema, query.where, this.name); // the same refusals as every adapter, before anything leaves
		if (query.orderBy) parseWhere(this.schema, { [query.orderBy.field]: null }, this.name);
		const body: WireQuery = {
			where: whereToWire(query.where),
			orderBy: query.orderBy,
			limit: query.limit
		};
		const { items } = (await this.#ok(await this.#call('POST', '/query', body))) as {
			items: WireEntity[];
		};
		return items.map((item) => entityFromWire<T>(this.schema, item));
	}

	protected async doCount(where?: Query['where']) {
		parseWhere(this.schema, where, this.name);
		const { count } = (await this.#ok(
			await this.#call('POST', '/count', { where: whereToWire(where) })
		)) as { count: number };
		return count;
	}

	/** Declares the collection once, and again if the service says it forgot it (it restarted). */
	async #declare() {
		this.#declared ??= (async () => {
			const response = await this.#send('PUT', this.#path, this.#declaration);
			await this.#ok(response);
		})().catch((error) => {
			this.#declared = undefined;
			throw error;
		});
		return this.#declared;
	}

	async #call(method: string, suffix: string, body?: unknown): Promise<Response> {
		await this.#declare();
		const response = await this.#send(method, this.#path + suffix, body);
		if (response.status !== 404) return response;
		const peek = await response
			.clone()
			.json()
			.catch(() => null);
		if ((peek as { error?: string } | null)?.error !== 'unknown-collection') return response;
		this.#declared = undefined;
		await this.#declare();
		return this.#send(method, this.#path + suffix, body);
	}

	async #send(method: string, url: string, body?: unknown): Promise<Response> {
		const extra =
			typeof this.#connection.headers === 'function'
				? await this.#connection.headers()
				: this.#connection.headers;
		return this.#connection.fetch(url, {
			method,
			headers: {
				Accept: 'application/json',
				...(body !== undefined && { 'Content-Type': 'application/json' }),
				...extra
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(this.#connection.timeoutMs)
		});
	}

	/** The answer's JSON, or the error its status stands for. */
	async #ok(response: Response): Promise<unknown> {
		const text = await response.text();
		const body = text
			? (() => {
					try {
						return JSON.parse(text);
					} catch {
						return text;
					}
				})()
			: null;
		if (response.ok) return body;
		const message =
			(body as { message?: string } | null)?.message ??
			(typeof body === 'string' ? body : `HTTP ${response.status}`);
		if (response.status === 409) throw new UniqueViolationError(this.name);
		if (response.status === 422) throw new SchemaError(message, this.name);
		throw new HttpError(
			response.status,
			body,
			`${this.#path} answered ${response.status}: ${message}`
		);
	}
}

/**
 * Collections that live in another service. Hand the factory to `createPacha({ collections })`, or to one plugin or system, and the
 * plugins do not notice. Names reach the service as they are asked (or as `names` renamed them).
 *
 *   const collections = httpCollections({ baseUrl: 'https://api.example.com/pacha', headers: { Authorization: `Bearer ${token}` } });
 */
export function httpCollections(options: HttpOptions): CollectionFactory {
	return <S extends EntitySchema>(name: string, collectionOptions: CollectionOptions<S>) =>
		new HttpCollection<Infer<S>>(options, name, collectionOptions);
}
