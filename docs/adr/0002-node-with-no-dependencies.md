# Node 24 with no dependencies

Node 24 runs TypeScript directly and includes SQLite, an HTTP server and a test runner. Together with a plain HTML, CSS and SVG dashboard, that covers a single-user tool without a build step or packages to keep updated.

`node:sqlite` is still marked experimental in Node 24, so its use is confined to `src/store.ts`. If the dashboard grows several pages or shared state, a front-end framework becomes worth its cost.

Access control is a single password. The server refuses to listen beyond the local machine without one, since the data is personal.
