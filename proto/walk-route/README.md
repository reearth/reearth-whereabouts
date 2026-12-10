# Walking routes: the prototype's search and page

The first search over the walk file, in JavaScript (`route.js`), and a page
that runs it; [trip-route](../trip-route) reads it too. The file, how it is
built and what was measured are in
[pipeline/walk-route](../../pipeline/walk-route/README.md); the search the API
runs is this, ported (packages/whereabouts/src/route/walk.ts, which
searches with mokuji/routing since). `route.js` reads walk files of
`walk-route` 2 only; the package reads 3, which build.ts writes now.

```sh
node proto/walk-route/serve.ts work/walk-route/walk.mokuji   # the page, http://localhost:8789/ (127.0.0.1 only)
```
