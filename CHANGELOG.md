# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.1] - 2026-12-22

### Fixed

- **A SvelteKit app no longer loads two copies of `@pacha-cms/core`.** The package now declares the `svelte` field and export condition, so Vite bundles it with the rest of pacha. Before, `instanceof` on the errors of a collection failed in the built app: a duplicated value (an email already in use) was answered with a 500. An app that worked around it with `ssr.noExternal` can drop that.

## [0.1.0] - 2026-12-21

### Added

- **Collections over HTTP:** an adapter whose database is another service.
- **`@pacha-cms/adapter-http/serve`**, the server side to expose your own collections over HTTP, and a FastAPI reference implementation (`reference/`). An unexpected storage failure is a generic `500` to the client; the reason goes to the `onError` option (`console.error` by default).
