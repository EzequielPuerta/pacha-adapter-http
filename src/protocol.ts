import { FieldDef, resolvePath } from '@pacha-cms/core/collections';
import type {
	AnyField,
	Condition,
	EntitySchema,
	FieldKind,
	IndexDef,
	Range
} from '@pacha-cms/core/collections';

/**
 * The wire format of pacha's collections over HTTP, version 1. Every message is JSON.
 *
 *   PUT    /{name}            declare the collection: { schema, indexes, key? }      -> 204
 *   GET    /{name}/{id}       read one                                              -> 200 entity | 404
 *   PUT    /{name}/{id}       put (insert or replace)                               -> 204
 *   POST   /{name}            insert, refusing an id that exists                    -> 201
 *   DELETE /{name}/{id}       remove                                                -> 204 | 404 (nothing there)
 *   POST   /{name}/query      { where, orderBy, limit }                             -> 200 { items: [entity] }
 *   POST   /{name}/count      { where }                                             -> 200 { count }
 *
 * Errors: 409 `{ error: 'unique' }` for a unique violation (including an existing id on insert), 422 `{ error: 'schema', message }`
 * for an entity or a query that does not fit the declared schema, 404 `{ error: 'unknown-collection' }` for a collection that was not
 * declared (the client declares it again and retries once), 401/403 for authorisation, anything else is a failure of the service.
 *
 * `key` is what the client's host calls the key of this collection, when it is not `id`: then the schema holds it under that name, the
 * entities carry it under that name, and `{id}` in the paths is its value. A service that stores whatever it is given needs nothing else.
 *
 * Dates travel as ISO 8601 text with milliseconds and a `Z` (`2026-12-05T10:00:00.123Z`); the declared schema says which fields are dates.
 */
export const PROTOCOL_VERSION = 1;

export interface WireField {
	kind: FieldKind;
	optional: boolean;
	nullable: boolean;
	values?: string[];
	sensitive?: boolean;
	format?: 'uuid';
}
export type WireSchema = Record<string, WireField>;
export type WireEntity = Record<string, unknown>;
export interface WireDeclaration {
	schema: WireSchema;
	indexes: IndexDef[];
	/** What the key is called, when not `id`. */
	key?: string;
}
export interface WireQuery {
	where?: Record<string, unknown>;
	orderBy?: { field: string; direction?: 'asc' | 'desc' };
	limit?: number;
}

export function schemaToWire(schema: EntitySchema): WireSchema {
	return Object.fromEntries(
		Object.entries(schema as Record<string, AnyField>).map(([name, field]) => [
			name,
			{
				kind: field.kind,
				optional: field.isOptional,
				nullable: field.isNullable,
				...(field.values && { values: [...field.values] }),
				...(field.isSensitive && { sensitive: true }),
				...(field.format && { format: field.format })
			}
		])
	);
}

const KINDS: FieldKind[] = ['text', 'integer', 'real', 'boolean', 'datetime', 'json'];

/** Builds the schema a declaration describes. Used by the server side, which only ever sees the declaration. */
export function schemaFromWire(wire: WireSchema): EntitySchema {
	const fields: Record<string, AnyField> = {};
	for (const [name, field] of Object.entries(wire)) {
		if (!field || !KINDS.includes(field.kind)) throw new Error(`Field "${name}" has no valid kind`);
		fields[name] = new FieldDef(
			field.kind,
			field.optional === true,
			field.nullable === true,
			field.values,
			field.sensitive === true,
			field.format === 'uuid' ? 'uuid' : undefined
		);
	}
	return fields as unknown as EntitySchema;
}

const isDateField = (schema: EntitySchema, path: string) => {
	const { field, inside } = resolvePath(schema, path);
	return field.kind === 'datetime' && inside.length === 0;
};

/** An entity as JSON: its dates as ISO text. */
export function entityToWire(schema: EntitySchema, entity: object): WireEntity {
	const out: WireEntity = {};
	for (const [key, value] of Object.entries(entity as Record<string, unknown>)) {
		if (value === undefined) continue;
		out[key] = value instanceof Date ? value.toISOString() : value;
	}
	return out;
}

/** An entity from JSON: the fields the schema says are dates become `Date`s. */
export function entityFromWire<T>(schema: EntitySchema, wire: WireEntity): T {
	const out: WireEntity = { ...wire };
	for (const [key, field] of Object.entries(schema as Record<string, AnyField>)) {
		if (field.kind === 'datetime' && typeof out[key] === 'string')
			out[key] = new Date(out[key] as string);
	}
	return out as T;
}

const toWireValue = (value: unknown) => (value instanceof Date ? value.toISOString() : value);
const fromWireValue = (value: unknown) => (typeof value === 'string' ? new Date(value) : value);

/** A `where` as JSON: dates as ISO text. */
export function whereToWire(
	where: Record<string, Condition> | undefined
): Record<string, unknown> | undefined {
	if (!where) return undefined;
	return Object.fromEntries(
		Object.entries(where).map(([path, condition]) => {
			if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
				const range = condition as Range;
				return [
					path,
					Object.fromEntries(
						Object.entries(range).map(([op, operand]) => [
							op,
							Array.isArray(operand) ? operand.map(toWireValue) : toWireValue(operand)
						])
					)
				];
			}
			return [path, toWireValue(condition)];
		})
	);
}

/** A `where` from JSON: the values compared with a date field become `Date`s. */
export function whereFromWire(
	schema: EntitySchema,
	where: Record<string, unknown> | undefined
): Record<string, Condition> | undefined {
	if (!where) return undefined;
	return Object.fromEntries(
		Object.entries(where).map(([path, condition]) => {
			if (!isDateField(schema, path)) return [path, condition as Condition];
			if (condition !== null && typeof condition === 'object') {
				return [
					path,
					Object.fromEntries(
						Object.entries(condition).map(([op, operand]) => [
							op,
							Array.isArray(operand) ? operand.map(fromWireValue) : fromWireValue(operand)
						])
					) as Range
				];
			}
			return [path, fromWireValue(condition) as Condition];
		})
	);
}
