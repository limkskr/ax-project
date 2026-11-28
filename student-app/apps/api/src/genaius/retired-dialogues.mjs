import { readFileSync } from 'node:fs';

const retiredIds = JSON.parse(readFileSync(new URL('../../../mobile/src/evaluation/retired-scripts.json', import.meta.url)));
const idsParameter = JSON.stringify(retiredIds);

// Called inside the connection's migration transaction, before the delivery worker can claim an event.
export function retireQueuedDialogues(db) {
  const target = 'conversation IN (SELECT value FROM json_each(?))';
  const affected = new Set();
  for (const table of ['requests', 'replies', 'events', 'replays']) {
    for (const { run } of db.prepare(`SELECT DISTINCT run FROM ${table} WHERE ${target}`).all(idsParameter)) affected.add(run);
  }
  db.prepare(`DELETE FROM receipts WHERE (json_valid(scope) AND json_extract(scope, '$[1]') IN (SELECT value FROM json_each(?)))
    OR trace IN (SELECT trace FROM replies WHERE ${target})
    OR trace IN (SELECT trace FROM events WHERE ${target})`).run(idsParameter, idsParameter, idsParameter);
  for (const table of ['events', 'replays', 'requests', 'replies']) {
    db.prepare(`DELETE FROM ${table} WHERE ${target}`).run(idsParameter);
  }
  const remove = db.prepare(`DELETE FROM runs WHERE id = ? AND mode = 'script'
    AND NOT EXISTS (SELECT 1 FROM requests WHERE run = runs.id)
    AND NOT EXISTS (SELECT 1 FROM replies WHERE run = runs.id)
    AND NOT EXISTS (SELECT 1 FROM events WHERE run = runs.id)
    AND NOT EXISTS (SELECT 1 FROM replays WHERE run = runs.id)`);
  for (const run of affected) remove.run(run);
}
