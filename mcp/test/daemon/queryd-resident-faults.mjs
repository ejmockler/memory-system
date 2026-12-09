import {existsSync} from "node:fs";
import {join} from "node:path";
import {Bm25Index} from "../../lib/recall/bm25-index.js";
import {HnswIndex} from "../../lib/recall/hnsw-index.js";
import {_setAfterVerifyHook} from "../../lib/recall/index-cache.js";

if (process.argv[1]?.endsWith("queryd-resident.js")) {
  const mv = process.argv[2];
  const active = part => existsSync(join(process.env.MEMORY_ROOT, mv + "-" + part + "-fault"));
  for (const [Index, part] of [[Bm25Index, "bm25"], [HnswIndex, "hnsw"]]) {
    const search = Index.prototype.search;
    Index.prototype.search = function(...args) {
      if (active(part)) throw Error("synthetic resident state fault");
      return search.apply(this, args);
    };
  }
  _setAfterVerifyHook(() => {
    if (active("load")) throw Error("synthetic loader error");
  });
}
