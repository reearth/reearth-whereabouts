# Driving routes: the prototype's search and page

The first search over the drive file, in JavaScript (`route.js` over the
levels, `ch.js` over a hierarchy), and a page that runs it. The file, how it
is built and what was measured are in
[pipeline/drive-route](../../pipeline/drive-route/README.md); the search the
API runs is these, ported (packages/whereabouts/src/route/drive.ts and
drive-ch.ts, which searches with mokuji/routing since). `ch.js` reads
hierarchies of `drive-ch` 4 only; the package reads 6, which ch.ts writes now.

```sh
node proto/drive-route/serve.ts work/drive-route/drive.mokuji   # the page, http://localhost:8790/ (127.0.0.1 only)
```
