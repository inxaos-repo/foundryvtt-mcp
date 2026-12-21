import { describe, expect, it, vi } from 'vitest';
import { makeClient, makeWorld, run } from './fixtures.js';

const PACK = 'aft.equipment';
const DOCS = [
  { _id: 'hippo000000000aa', name: 'Hippocampus', type: 'item', system: { a: 1 } },
  { _id: 'water000000000bb', name: 'Waterskin', type: 'item', system: { b: 2 } },
];

/** Mimics Foundry: an index returns only the requested fields, and a query on
 * an undefined _id matches the first document. */
function packClient() {
  const w = makeWorld();
  (w as unknown as { packs: unknown[] }).packs = [{ id: PACK, type: 'Item' }];
  const m = makeClient(w);
  (m.client as unknown as { gmGet: unknown }).gmGet = vi.fn(
    async (
      _t: string,
      op: { index?: boolean; indexFields?: string[]; query?: { _id?: string } },
    ) => {
      if (op.index) {
        return DOCS.map((d) =>
          Object.fromEntries(Object.entries(d).filter(([k]) => (op.indexFields ?? []).includes(k))),
        );
      }
      const id = op.query?._id;
      return id === undefined ? [DOCS[0]] : DOCS.filter((d) => d._id === id);
    },
  );
  return m;
}

describe('import_from_compendium', () => {
  it('imports the named entry, not the first document in the pack', async () => {
    const { client, gmModify } = packClient();
    await run('import_from_compendium', client, { pack: PACK, entry: 'Waterskin' });
    const created = gmModify.mock.calls.find((c) => c[1] === 'create');
    expect(created).toBeDefined();
    expect(created?.[0]).toBe('Item');
    const data = ((created as unknown[])[2] as { data: Array<Record<string, unknown>> }).data[0];
    expect(data?.name).toBe('Waterskin');
    expect(data?.system).toEqual({ b: 2 });
  });

  it('imports by entry id', async () => {
    const { client, gmModify } = packClient();
    await run('import_from_compendium', client, { pack: PACK, entry: 'water000000000bb' });
    const created = gmModify.mock.calls.find((c) => c[1] === 'create');
    expect(
      ((created as unknown[])[2] as { data: Array<Record<string, unknown>> }).data[0]?.name,
    ).toBe('Waterskin');
  });
});
