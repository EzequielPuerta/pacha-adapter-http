"""
pacha's collections over HTTP, the server side, for FastAPI.

A SvelteKit app (or any client) that uses `httpCollections` from `@pacha-cms/adapter-http` talks to this router as if it were its
database. The protocol is in `src/protocol.ts` of the adapter and in its README: JSON over seven routes.

    app = FastAPI()
    app.include_router(create_router(MemoryBackend(), dependencies=[Depends(check_token)]), prefix="/pacha")

`MemoryBackend` keeps everything in a dict: enough to try it and to prove the protocol, not to run on. Write a `Backend` for your own
database (SQLAlchemy, Mongo, whatever your service already uses) and the rest of this file does not change. What a backend promises
is what pacha promises of every collection:

- an entity is a dict with an `id`; `put` replaces it, `insert` refuses an id that exists, and both are one atomic step;
- a unique index is a constraint: an entity takes part in it only when every indexed field has a value, and a violation raises
  `UniqueViolation` (the router answers 409);
- writes that do not fit the declared schema raise `SchemaViolation` (422);
- `find` answers in the order of the query, or of insertion; `where` is equality, `null` meaning "no value", and the comparisons
  `lt`, `lte`, `gt`, `gte` and `in`, which only match values of the same type.
"""

from __future__ import annotations

import copy
import functools
import json
import math
import re
from datetime import datetime, timezone
from typing import Any, Iterable

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

NAME = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
KINDS = {"text", "integer", "real", "boolean", "datetime", "json"}
OPERATORS = ("lt", "lte", "gt", "gte", "in")
MISSING = object()


class UniqueViolation(Exception):
    pass


class SchemaViolation(Exception):
    pass


class UnknownCollection(Exception):
    pass


# --------------------------------------------------------------------------- values


def canonical_datetime(value: Any) -> str:
    """Dates travel as ISO 8601 text; they are kept with milliseconds and a Z, which sorts and compares as text."""
    if not isinstance(value, str):
        raise ValueError("not a string")
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    parsed = parsed.astimezone(timezone.utc)
    return parsed.strftime("%Y-%m-%dT%H:%M:%S.") + f"{parsed.microsecond // 1000:03d}Z"


def is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def same_value(a: Any, b: Any) -> bool:
    """JavaScript's `===` on JSON scalars: a boolean is never a number, and 1 is 1.0."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if is_number(a) and is_number(b):
        return a == b
    if isinstance(a, str) and isinstance(b, str):
        return a == b
    return a is None and b is None


def normal(value: Any) -> str:
    """A form in which two values are equal exactly when pacha says they are (1.0 is 1, true is not 1)."""

    def fix(item: Any) -> Any:
        if isinstance(item, float) and item.is_integer():
            return int(item)
        if isinstance(item, dict):
            return {key: fix(inner) for key, inner in item.items()}
        if isinstance(item, list):
            return [fix(inner) for inner in item]
        return item

    return json.dumps(fix(value), sort_keys=True, separators=(",", ":"))


def comparable(a: Any, b: Any) -> bool:
    return (is_number(a) and is_number(b)) or (isinstance(a, str) and isinstance(b, str))


# --------------------------------------------------------------------------- schema


class Schema:
    def __init__(self, declaration: dict[str, Any], key: str = "id"):
        # `key` is what this collection calls its key; the declaration is the schema as stored (the key field is called `key`).
        if not isinstance(declaration, dict) or key not in declaration:
            raise SchemaViolation(f"A schema needs a {key} field")
        self.key = key
        for name, field in declaration.items():
            if not NAME.match(name) or not isinstance(field, dict) or field.get("kind") not in KINDS:
                raise SchemaViolation(f'Field "{name}" is not valid')
        self.fields = declaration

    def resolve(self, path: str) -> tuple[str, list[str], dict[str, Any]]:
        root, *inside = path.split(".")
        if root not in self.fields:
            raise SchemaViolation(f'Unknown field "{root}" (the schema declares: {", ".join(self.fields)})')
        if inside and self.fields[root]["kind"] != "json":
            raise SchemaViolation(f'Field "{root}" is {self.fields[root]["kind"]}, so "{path}" cannot reach inside it')
        return root, inside, self.fields[root]

    def value_at(self, entity: dict[str, Any], path: str) -> Any:
        root, inside, _ = self.resolve(path)
        current: Any = entity.get(root)
        for key in inside:
            if not isinstance(current, dict):
                return None
            current = current.get(key)
        return current

    def validate(self, entity: Any) -> dict[str, Any]:
        """Checks an entity against the schema and returns it ready to store (dates in their canonical form)."""
        if not isinstance(entity, dict):
            raise SchemaViolation("An entity is a JSON object")
        for key in entity:
            if key not in self.fields:
                raise SchemaViolation(f'unknown field "{key}" (the schema declares: {", ".join(self.fields)})')
        out: dict[str, Any] = {}
        for key, field in self.fields.items():
            value = entity.get(key, MISSING)
            if value is MISSING:
                if not field.get("optional"):
                    raise SchemaViolation(f'missing required field "{key}"')
                continue
            if value is None:
                if not field.get("nullable"):
                    raise SchemaViolation(f'field "{key}" cannot be null')
                out[key] = None
                continue
            kind = field["kind"]
            if field.get("values") and value not in field["values"]:
                raise SchemaViolation(f'field "{key}" must be one of {", ".join(json.dumps(v) for v in field["values"])}, got {json.dumps(value)}')
            if not self._fits(kind, value):
                raise SchemaViolation(f'field "{key}" must be {kind}')
            out[key] = canonical_datetime(value) if kind == "datetime" else value
        return out

    @staticmethod
    def _fits(kind: str, value: Any) -> bool:
        if kind == "text":
            return isinstance(value, str)
        if kind == "integer":
            return isinstance(value, int) and not isinstance(value, bool) and abs(value) <= 2**53 - 1
        if kind == "real":
            return is_number(value) and math.isfinite(value)
        if kind == "boolean":
            return isinstance(value, bool)
        if kind == "datetime":
            try:
                canonical_datetime(value)
                return True
            except (ValueError, TypeError):
                return False
        return True

    def condition(self, path: str, condition: Any) -> Any:
        """A `where` entry as the backend evaluates it: dates in their canonical form."""
        root, inside, field = self.resolve(path)
        is_date = field["kind"] == "datetime" and not inside

        def fix(operand: Any) -> Any:
            return canonical_datetime(operand) if is_date and isinstance(operand, str) else operand

        if isinstance(condition, dict):
            unknown = [key for key in condition if key not in OPERATORS]
            if unknown:
                raise SchemaViolation(f'unknown comparison "{unknown[0]}" on "{path}" (use {", ".join(OPERATORS)})')
            if not condition:
                raise SchemaViolation(f'the comparison on "{path}" needs at least one of {", ".join(OPERATORS)}')
            return {key: ([fix(v) for v in operand] if key == "in" else fix(operand)) for key, operand in condition.items()}
        return fix(condition)


# --------------------------------------------------------------------------- the backend contract


class Backend:
    """What the router needs from a database. Every method is async so a real one can await its driver."""

    async def declare(self, name: str, schema: dict[str, Any], indexes: list[dict[str, Any]], key: str = "id") -> None:
        """`key` is what the client calls the key of this collection (`id` unless its host chose another name). The schema has it under that name."""
        raise NotImplementedError

    def key_of(self, name: str) -> str:
        """What the declared collection calls its key. Override it if `declare` can be given another one."""
        return "id"

    async def get(self, name: str, entity_id: str) -> dict[str, Any] | None:
        raise NotImplementedError

    async def put(self, name: str, entity: dict[str, Any]) -> None:
        """Insert or replace by id. Raises UniqueViolation or SchemaViolation."""
        raise NotImplementedError

    async def insert(self, name: str, entity: dict[str, Any]) -> None:
        """Insert only if the id is free, atomically. Raises UniqueViolation or SchemaViolation."""
        raise NotImplementedError

    async def remove(self, name: str, entity_id: str) -> bool:
        raise NotImplementedError

    async def find(self, name: str, where: dict[str, Any] | None, order_by: dict[str, Any] | None, limit: int | None) -> list[dict[str, Any]]:
        raise NotImplementedError

    async def count(self, name: str, where: dict[str, Any] | None) -> int:
        raise NotImplementedError


class MemoryBackend(Backend):
    """Everything in dicts. Nothing survives a restart, and a restart forgets the declarations too (clients declare again)."""

    def __init__(self) -> None:
        self._collections: dict[str, dict[str, Any]] = {}

    def reset(self) -> None:
        self._collections.clear()

    def _get(self, name: str) -> dict[str, Any]:
        if name not in self._collections:
            raise UnknownCollection(name)
        return self._collections[name]

    def key_of(self, name: str) -> str:
        return self._get(name)["schema"].key

    async def declare(self, name: str, schema: dict[str, Any], indexes: list[dict[str, Any]], key: str = "id") -> None:
        declared = Schema(schema, key)
        for index in indexes:
            if not index.get("fields"):
                raise SchemaViolation("An index needs at least one field")
            for field in index["fields"]:
                declared.resolve(field)
        existing = self._collections.get(name)
        self._collections[name] = {"schema": declared, "indexes": indexes, "items": existing["items"] if existing else {}}

    async def get(self, name: str, entity_id: str) -> dict[str, Any] | None:
        item = self._get(name)["items"].get(entity_id)
        return copy.deepcopy(item) if item is not None else None

    def _check_unique(self, collection: dict[str, Any], entity: dict[str, Any]) -> None:
        schema: Schema = collection["schema"]
        for index in collection["indexes"]:
            if not index.get("unique"):
                continue
            values = [schema.value_at(entity, field) for field in index["fields"]]
            if any(value is None for value in values):
                continue
            key = normal(values)
            for other in collection["items"].values():
                if other[schema.key] == entity[schema.key]:
                    continue
                if normal([schema.value_at(other, field) for field in index["fields"]]) == key:
                    raise UniqueViolation(name_of(index))

    async def put(self, name: str, entity: dict[str, Any]) -> None:
        collection = self._get(name)
        stored = collection["schema"].validate(entity)
        self._check_unique(collection, stored)
        collection["items"][stored[collection["schema"].key]] = stored

    async def insert(self, name: str, entity: dict[str, Any]) -> None:
        collection = self._get(name)
        stored = collection["schema"].validate(entity)
        identity = stored[collection["schema"].key]
        if identity in collection["items"]:
            raise UniqueViolation(collection["schema"].key)
        self._check_unique(collection, stored)
        collection["items"][identity] = stored

    async def remove(self, name: str, entity_id: str) -> bool:
        return self._get(name)["items"].pop(entity_id, None) is not None

    def _matcher(self, collection: dict[str, Any], where: dict[str, Any] | None):
        schema: Schema = collection["schema"]
        checks = []
        for path, condition in (where or {}).items():
            condition = schema.condition(path, condition)
            checks.append((path, condition))

        def test(entity: dict[str, Any]) -> bool:
            for path, condition in checks:
                value = schema.value_at(entity, path)
                if isinstance(condition, dict):
                    if value is None:
                        return False
                    for operator, operand in condition.items():
                        if operator == "in":
                            if not any(same_value(item, value) for item in operand):
                                return False
                        elif not (comparable(value, operand) and COMPARE[operator](value, operand)):
                            return False
                elif not same_value(value, condition):
                    return False
            return True

        return test

    async def find(self, name: str, where: dict[str, Any] | None, order_by: dict[str, Any] | None, limit: int | None) -> list[dict[str, Any]]:
        collection = self._get(name)
        test = self._matcher(collection, where)
        items = [item for item in collection["items"].values() if test(item)]
        if order_by:
            schema: Schema = collection["schema"]
            sign = -1 if order_by.get("direction") == "desc" else 1

            def compare(a: dict[str, Any], b: dict[str, Any]) -> int:
                x, y = schema.value_at(a, order_by["field"]), schema.value_at(b, order_by["field"])
                if not comparable(x, y):
                    return 0
                return (-1 if x < y else 1 if x > y else 0) * sign

            items.sort(key=functools.cmp_to_key(compare))
        if limit is not None:
            items = items[: max(0, int(limit))]
        return [copy.deepcopy(item) for item in items]

    async def count(self, name: str, where: dict[str, Any] | None) -> int:
        collection = self._get(name)
        test = self._matcher(collection, where)
        return sum(1 for item in collection["items"].values() if test(item))


COMPARE = {
    "lt": lambda a, b: a < b,
    "lte": lambda a, b: a <= b,
    "gt": lambda a, b: a > b,
    "gte": lambda a, b: a >= b,
}


def name_of(index: dict[str, Any]) -> str:
    return ",".join(index["fields"])


# --------------------------------------------------------------------------- the router


def _error(status: int, error: str, message: str | None = None) -> JSONResponse:
    return JSONResponse({"error": error, **({"message": message} if message else {})}, status_code=status)


def create_router(backend: Backend, dependencies: Iterable[Any] | None = None) -> APIRouter:
    """The seven routes of pacha's collection protocol (version 1) over a backend. `dependencies` is where authentication goes."""
    router = APIRouter(dependencies=list(dependencies or []))

    async def guarded(name: str, action):
        if not NAME.match(name):
            return _error(404, "not-found")
        try:
            return await action()
        except UniqueViolation as error:
            return _error(409, "unique", str(error))
        except SchemaViolation as error:
            return _error(422, "schema", str(error))
        except UnknownCollection:
            return _error(404, "unknown-collection", f"Declare the collection first: PUT /{name}")

    async def body(request: Request) -> Any:
        try:
            return await request.json()
        except ValueError:
            raise SchemaViolation("The body is not valid JSON")

    @router.put("/{name}")
    async def declare(name: str, request: Request):
        async def action():
            declaration = await body(request)
            await backend.declare(name, declaration.get("schema", {}), declaration.get("indexes", []), declaration.get("key", "id"))
            return Response(status_code=204)

        return await guarded(name, action)

    @router.post("/{name}")
    async def insert(name: str, request: Request):
        async def action():
            await backend.insert(name, await body(request))
            return Response(status_code=201)

        return await guarded(name, action)

    @router.post("/{name}/query")
    async def query(name: str, request: Request):
        async def action():
            q = await body(request)
            items = await backend.find(name, q.get("where"), q.get("orderBy"), q.get("limit"))
            return JSONResponse({"items": items})

        return await guarded(name, action)

    @router.post("/{name}/count")
    async def count(name: str, request: Request):
        async def action():
            q = await body(request)
            return JSONResponse({"count": await backend.count(name, q.get("where"))})

        return await guarded(name, action)

    @router.get("/{name}/{entity_id}")
    async def read(name: str, entity_id: str):
        async def action():
            item = await backend.get(name, entity_id)
            return JSONResponse(item) if item is not None else _error(404, "not-found")

        return await guarded(name, action)

    @router.put("/{name}/{entity_id}")
    async def put(name: str, entity_id: str, request: Request):
        async def action():
            entity = await body(request)
            if isinstance(entity, dict):
                entity[backend.key_of(name)] = entity_id
            await backend.put(name, entity)
            return Response(status_code=204)

        return await guarded(name, action)

    @router.delete("/{name}/{entity_id}")
    async def delete(name: str, entity_id: str):
        async def action():
            return Response(status_code=204) if await backend.remove(name, entity_id) else _error(404, "not-found")

        return await guarded(name, action)

    return router
