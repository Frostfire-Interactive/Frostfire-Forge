import { expect, test } from "bun:test";
import { ID_COUNTER } from "../cluster/ids";
import { KEPT_KEYS } from "../utility/cluster-redis";

// A connection's id is its account's session_id, unique in the database, and an account held in the world when the cluster
// stopped keeps its id there: a counter started again at each cluster start gave that id to the next login, which the
// database refused (Duplicate entry for accounts.session_id).
test("starting the cluster again keeps the world id counter, so no id is given twice", () => {
  expect(ID_COUNTER.startsWith("cells:")).toBe(true);
  expect(KEPT_KEYS.has(ID_COUNTER)).toBe(true);
});
