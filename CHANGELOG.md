# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres to [Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-21

### Added

- **Collections over HTTP:** an adapter whose database is another service.
- **`@pacha-cms/adapter-http/serve`**, the server side to expose your own collections over HTTP, and a FastAPI reference implementation (`reference/`). An unexpected storage failure is a generic `500` to the client; the reason goes to the `onError` option (`console.error` by default).
