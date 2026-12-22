# @pacha-cms/adapter-http

[![npm](https://img.shields.io/npm/v/@pacha-cms/adapter-http?label=npm&logo=npm&logoColor=white)](https://www.npmjs.com/package/@pacha-cms/adapter-http)
[![GitHub release (latest by date)](https://img.shields.io/github/v/release/EzequielPuerta/pacha-adapter-http?label=Latest%20Release&display_name=tag&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-http/releases/latest)
![GitHub License](https://img.shields.io/github/license/EzequielPuerta/pacha-adapter-http?label=License&logo=github&logoColor=white)
[![CI](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-http/ci.yml?branch=main&label=CI&logo=githubactions&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-http/actions/workflows/ci.yml)
[![CodeQL](https://img.shields.io/github/actions/workflow/status/EzequielPuerta/pacha-adapter-http/codeql.yml?branch=main&label=CodeQL&logo=github&logoColor=white)](https://github.com/EzequielPuerta/pacha-adapter-http/actions/workflows/codeql.yml)

Collections over HTTP for [pacha](https://github.com/EzequielPuerta/pacha). The database of a pacha app is **another service**: a backend written in Python, in Go, or another SvelteKit app. The plugins do not notice, because they only ever see a `Collection`.

- **A client:** `httpCollections(...)` is a collection factory like `sqliteCollections` or `mongooseCollections`: hand it to `createPacha`, to one plugin or to one system.
- **A server for Node:** `serveCollections(...)` exposes any collection factory (memory, SQLite, Mongo…) as a standard `(Request) => Response`, so a SvelteKit app can serve its collections to another one.
- **A server for Python:** a FastAPI router in [`reference/fastapi`](reference/fastapi), complete and tested against the same conformance suite as every adapter. Write a `Backend` for your own database and mount it.
- **The same promises as every adapter:** writes are checked against the schema before they leave, a unique violation is a `UniqueViolationError`, a service that fails is a `StorageError`.

## Install

```bash
pnpm add @pacha-cms/core @pacha-cms/adapter-http
```

## Usage

```ts
// src/lib/server/pacha.ts
import { createPacha } from '@pacha-cms/core';
import { httpCollections } from '@pacha-cms/adapter-http';

const collections = httpCollections({
	baseUrl: 'https://api.example.com/pacha',
	headers: () => ({ Authorization: `Bearer ${env.PACHA_API_TOKEN}` })   // an object, or a function called for every request
});

export const pacha = createPacha({ plugins: [chakana, khipu, harawi], collections });
```

Only some of the data can live elsewhere. For example, the users in the backend and everything else here:

```ts
createPacha({
	plugins: [createChakana({ secret, collections: httpCollections({ baseUrl, headers }) }), khipu],
	collections: sqliteCollections(db)
});
```

| Option | Default | What it does |
|---|---|---|
| `baseUrl` | required | Where the service lives, up to the prefix of the collections. |
| `headers` | none | Headers for every request (authentication): an object, or a sync or async function. |
| `fetch` | global `fetch` | What makes the requests: your own, to add retries, tracing or a test double. |
| `timeoutMs` | `10000` | How long to wait for an answer before the request fails. |
| `ready` | none | Awaited before every operation. |

A collection is named as the plugin asked for it (`chakana_users`), or as the host's `names` renamed it. Collection names are letters, digits and underscores.

## Serving collections from Node

```ts
// src/routes/api/pacha/[...path]/+server.ts   (SvelteKit)
import { serveCollections } from '@pacha-cms/adapter-http/serve';

const handle = serveCollections(collections, {
	basePath: '/api/pacha',
	authorize: (request) => request.headers.get('authorization') === `Bearer ${env.PACHA_API_TOKEN}`
});

export const GET = ({ request }) => handle(request);
export const PUT = ({ request }) => handle(request);
export const POST = ({ request }) => handle(request);
export const DELETE = ({ request }) => handle(request);
```

Without `authorize` the endpoint is open to anyone who can reach it: always pass one.

## Serving collections from Python

```bash
cd reference/fastapi
uv run --no-project --with fastapi --with uvicorn python serve.py --port 8765   # the reference server, in memory
```

```python
# your FastAPI app
from fastapi import Depends, FastAPI
from pacha_collections import Backend, create_router

class MyBackend(Backend):
    ...   # get, put, insert, remove, find, count, declare, over your own database

app = FastAPI()
app.include_router(create_router(MyBackend(), dependencies=[Depends(check_token)]), prefix="/pacha")
```

`MemoryBackend`, in the same file, implements every rule of the protocol and is the best place to see what a backend must do: schema validation, unique and compound indexes that only count entities whose fields all have a value, equality and comparisons that only match values of the same type, ordering and limits. It keeps everything in dicts, so it is for trying and for proving the protocol, not for running on.

If your service already has users, roles or documents with a shape of their own, do not bend pacha to it: shape what the backend exposes to what the plugin asks for (chakana's collection `chakana_users`, with the fields of its schema), and keep your own tables behind it.

## The protocol

Version 1. Everything is JSON, and dates travel as ISO 8601 text with milliseconds and a `Z` (`2026-12-05T10:00:00.123Z`); the declared schema says which fields are dates.

| Request | Meaning | Answer |
|---|---|---|
| `PUT /{name}` `{ schema, indexes }` | Declare the collection. The client sends it once, before its first operation, and again if the service says it forgot it. | `204` |
| `GET /{name}/{id}` | Read one. | `200` entity, `404` |
| `PUT /{name}/{id}` entity | Put: insert, or replace the one with that id. | `204` |
| `POST /{name}` entity | Insert, refusing an id that exists. | `201` |
| `DELETE /{name}/{id}` | Remove. | `204`, `404` when there was nothing |
| `POST /{name}/query` `{ where, orderBy, limit }` | Find. | `200` `{ items }` |
| `POST /{name}/count` `{ where }` | Count. | `200` `{ count }` |

`PUT /{name}` carries a `key` when the client's host called the key something other than `id` (`{ schema, indexes, key: 'codigo' }`): then the schema holds the key under that name, the entities carry it under that name, and the `{id}` in the paths is its value. A service that stores what it receives needs nothing else; `Backend.declare` gets it as a fourth argument.

`schema` maps each field to `{ kind, optional, nullable, values?, sensitive?, format? }`, with `kind` one of `text`, `integer`, `real`, `boolean`, `datetime`, `json`. `indexes` is a list of `{ fields, unique }`. In a `where`, a value means equality (`null` meaning "no value") and an object means a comparison: `{ gte: 5, lt: 10 }`, `{ in: ['a', 'b'] }`.

| Status | Means | The client raises |
|---|---|---|
| `409` `{ error: 'unique' }` | A unique index, or an existing id on insert | `UniqueViolationError` |
| `422` `{ error: 'schema', message }` | The entity or the query does not fit the declared schema | `SchemaError` |
| `404` `{ error: 'unknown-collection' }` | Not declared (the service restarted): the client declares it again and retries once | |
| `500` `{ error: 'storage', message: 'Internal server error' }` | The storage threw something unexpected. The reason never leaves the server: `serveCollections` hands it to `onError` (`console.error` by default) | `StorageError` |
| `401`, `403`, `5xx`, a network failure, a timeout | The service failed | `StorageError`, with the `HttpError` or the network error as `cause` |

## Limits, on purpose

- **One request per operation.** There is no batching and no transaction across collections, like in every pacha adapter. Mind the latency of the link: chakana reads the user on each check of permissions, so keep the service close, or keep sessions as signed cookies.
- **No escape hatch.** `native` and `findNative` are for engines. Whatever is not in the contract (aggregations, text search) is the backend's own business.
- **Uniqueness is the backend's.** The promise that two simultaneous sign-ups with one email cannot both win holds only if the backend's database enforces the index atomically, which any real one does.

## Tests

The client passes pacha's conformance suite against `serveCollections` (over memory and over SQLite), and against the Python reference server:

```bash
pnpm test              # the first two, with no network
pnpm test:fastapi      # also starts the Python server with uv and runs the suite against it
```

To check a backend of your own, point the suite at it: `PACHA_TEST_FASTAPI_URL=http://localhost:8000/pacha pnpm test` (it needs `POST /__reset`, as `serve.py` has, so every test starts empty).

## License

MIT © Ezequiel Puerta
