import type { FoundryClient } from '../../foundry/client.js';
import { GmToolError, type Obj, ok, str, strList, world } from './helpers.js';
import type { GmToolSpec } from './tool-spec.js';

/**
 * Whether gm_document may create or edit script macros. Script macros run
 * arbitrary JavaScript in every client that executes them, so this is off unless
 * FOUNDRY_ALLOW_SCRIPT_MACROS=true. Chat macros are always allowed.
 */
export function scriptMacrosAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.FOUNDRY_ALLOW_SCRIPT_MACROS ?? '').toLowerCase() === 'true';
}

const SCRIPT_MACRO_REFUSAL =
  'Script macros are disabled on this server (set FOUNDRY_ALLOW_SCRIPT_MACROS=true to allow). Chat macros are always allowed.';

async function existingMacroType(client: FoundryClient, id: string): Promise<string | undefined> {
  const cached = ((world(client).macros ?? []) as Obj[]).find((m) => m._id === id);
  if (cached) {
    return typeof cached.type === 'string' ? cached.type : 'chat';
  }
  const res = (await client.gmGet('Macro', { query: { _id: id } })) as Obj[];
  const found = Array.isArray(res) ? res.find((m) => m._id === id) : undefined;
  return found ? (typeof found.type === 'string' ? found.type : 'chat') : undefined;
}

/** Throws when a Macro create/update would produce or edit a script macro. */
export async function guardScriptMacros(
  client: FoundryClient,
  action: 'create' | 'update',
  list: Obj[],
): Promise<void> {
  if (scriptMacrosAllowed()) {
    return;
  }
  for (const d of list) {
    if (d.type === 'script') {
      throw new GmToolError(SCRIPT_MACRO_REFUSAL);
    }
    if (action === 'update' && ('command' in d || 'type' in d)) {
      const current = await existingMacroType(client, String(d._id));
      // Unknown macros fail closed: we cannot prove they are not scripts.
      if (current === undefined || current === 'script') {
        throw new GmToolError(SCRIPT_MACRO_REFUSAL);
      }
    }
  }
}

/** Document types gm_document may touch, with their parent (if embedded).
 * `worldToo`: may also live at world level or in a compendium (parent optional). */
export const DOCUMENT_TYPES: Record<string, { parent?: string[]; worldToo?: boolean }> = {
  Scene: {},
  Actor: {},
  Item: { parent: ['Actor'], worldToo: true },
  JournalEntry: {},
  JournalEntryPage: { parent: ['JournalEntry'] },
  RollTable: {},
  TableResult: { parent: ['RollTable'] },
  Combat: {},
  Combatant: { parent: ['Combat'] },
  ChatMessage: {},
  Playlist: {},
  PlaylistSound: { parent: ['Playlist'] },
  Folder: {},
  Macro: {},
  Token: { parent: ['Scene'] },
  Wall: { parent: ['Scene'] },
  AmbientLight: { parent: ['Scene'] },
  AmbientSound: { parent: ['Scene'] },
  Note: { parent: ['Scene'] },
  Tile: { parent: ['Scene'] },
  Drawing: { parent: ['Scene'] },
  Region: { parent: ['Scene'] },
  MeasuredTemplate: { parent: ['Scene'] },
  ActiveEffect: { parent: ['Actor', 'Item'] },
  FogExploration: {},
  // World settings (e.g. system counters like dune.momentum). value is a JSON string.
  Setting: {},
  // Users: read a safe subset, and set the assigned character only.
  User: {},
};

const USER_FIELDS = ['_id', 'name', 'role', 'character'] as const;

/** Users may only have their assigned character changed: never role, name or password. */
function guardUserWrite(action: string, list: Obj[]): void {
  const allowed = list.every((d) => Object.keys(d).every((k) => k === '_id' || k === 'character'));
  if (action !== 'update' || !allowed) {
    throw new GmToolError('User documents: only get, and update of {_id, character}, are allowed');
  }
}

export const documentTools: GmToolSpec[] = [
  {
    name: 'gm_document',
    description:
      'Generic create/update/delete/get for any Foundry document or embedded document (Scene, Token, Wall, AmbientLight, AmbientSound, Note, Tile, Drawing, Region, Actor, Item, ActiveEffect, JournalEntry, JournalEntryPage, RollTable, Combat, Combatant, ChatMessage, Playlist, PlaylistSound, Setting…). User = get (id, name, role, character) and update of {_id, character} only. Setting = world setting {key:"<ns>.<name>", value:<JSON string>}; get with query {key}. Use the specific tools first; this is the escape hatch. Embedded types need parentType+parentId. update takes data (or its alias updates): object(s) each with _id, or a single object plus id; delete needs ids. Writes require FOUNDRY_WRITE_ENABLED=true. Creating or editing script macros (Macro type "script") additionally requires FOUNDRY_ALLOW_SCRIPT_MACROS=true; chat macros are always allowed.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'create', 'update', 'delete'] },
        documentType: { type: 'string', enum: Object.keys(DOCUMENT_TYPES) },
        parentType: {
          type: 'string',
          description: 'Parent document type for embedded docs (Scene, Actor, Combat…)',
        },
        parentId: { type: 'string', description: 'Parent document id for embedded docs' },
        data: {
          description:
            'create: object or array of objects; update: object(s) each with _id (dot-notation keys allowed)',
          oneOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' } }],
        },
        updates: {
          description: 'update: alias for data (object or array of objects with _id)',
          oneOf: [{ type: 'object' }, { type: 'array', items: { type: 'object' } }],
        },
        id: {
          type: 'string',
          description: 'update: id of the document when data is a single object without _id',
        },
        ids: { type: 'array', items: { type: 'string' }, description: 'delete: ids to delete' },
        query: {
          type: 'object',
          description: 'get: field filter, e.g. {"_id":"..."} or {"scene":"..."}',
        },
        pack: {
          type: 'string',
          description: 'get: compendium pack id to read from instead of the world',
        },
      },
      required: ['action', 'documentType'],
    },
    async run(client, args) {
      const action = str(args, 'action') as 'get' | 'create' | 'update' | 'delete';
      const type = str(args, 'documentType') as string;
      const spec = DOCUMENT_TYPES[type];
      if (!spec) {
        throw new GmToolError(`Unsupported documentType ${type}`);
      }
      const parentType = str(args, 'parentType', false);
      const parentId = str(args, 'parentId', false);
      let parentUuid: string | undefined;
      if (spec.parent && !(spec.worldToo && !parentType && !parentId)) {
        if (!parentType || !parentId) {
          throw new GmToolError(
            `${type} is embedded: pass parentType (${spec.parent.join('|')}) and parentId`,
          );
        }
        if (!spec.parent.includes(parentType)) {
          throw new GmToolError(`${type} parent must be ${spec.parent.join(' or ')}`);
        }
        parentUuid = `${parentType}.${parentId}`;
      }
      const base: Obj = parentUuid ? { parentUuid } : {};
      if (action === 'get') {
        const pack = str(args, 'pack', false);
        const query = (args.query as Obj) ?? {};
        let res = (await client.gmGet(type, {
          ...base,
          query,
          ...(pack ? { pack } : {}),
        })) as Obj[];
        // For embedded documents the server returns the parent's whole collection
        // and ignores `query`, so apply the filter locally.
        if (parentUuid) {
          res = res.filter((d) => Object.entries(query).every(([k, v]) => d[k] === v));
        }
        if (type === 'User') {
          res = res.map((u) => Object.fromEntries(USER_FIELDS.map((k) => [k, u[k] ?? null])));
        }
        return ok(`📄 ${res.length} ${type} document(s)`, res.slice(0, 50));
      }
      if (action === 'delete') {
        if (type === 'User') {
          guardUserWrite(action, []);
        }
        const ids = strList(args, 'ids');
        if (!ids.length) {
          throw new GmToolError('delete needs ids');
        }
        const res = await client.gmModify(type, 'delete', { ...base, ids });
        return ok(`🗑️ Deleted ${res.length} ${type}`, res);
      }
      // `updates` mirrors the Foundry operation field name and is accepted as an
      // alias of `data` for updates.
      const raw = args.data ?? (action === 'update' ? args.updates : undefined);
      let list = (Array.isArray(raw) ? raw : raw ? [raw] : []) as Obj[];
      if (!list.length) {
        throw new GmToolError(
          action === 'update'
            ? 'update needs data (or updates): object(s) each with _id'
            : `${action} needs data`,
        );
      }
      const id = str(args, 'id', false);
      if (action === 'update' && id && list.length === 1 && list[0]?._id === undefined) {
        list = [{ ...(list[0] as Obj), _id: id }];
      }
      if (type === 'User') {
        guardUserWrite(action, list);
      }
      if (type === 'Macro' && !parentUuid) {
        if (action === 'update' && !list.every((d) => typeof d._id === 'string')) {
          throw new GmToolError('update data objects must each include _id');
        }
        await guardScriptMacros(client, action, list);
      }
      if (action === 'create') {
        if (type === 'ChatMessage') {
          // Foundry v14 rejects ChatMessage without author ("author: may not be
          // null"); the browser client fills it in, the socket API does not.
          const me = world(client).userId;
          list = list.map((d) => (d.author ? d : { ...d, author: me }));
        }
        const res = (await client.gmModify(type, 'create', { ...base, data: list })) as Obj[];
        return ok(
          `✅ Created ${res.length} ${type}: ${res.map((r) => `${r.name ?? ''} (${r._id})`).join(', ')}`,
          res.map((r) => ({ _id: r._id, name: r.name })),
        );
      }
      if (!list.every((d) => typeof d._id === 'string')) {
        throw new GmToolError('update data objects must each include _id');
      }
      // Token position changes must be sent as movements to render live.
      const res =
        type === 'Token' && parentType === 'Scene' && parentId
          ? await client.updateTokens(parentId, list)
          : await client.gmModify(type, 'update', { ...base, updates: list, diff: true });
      return ok(`✏️ Updated ${res.length} ${type}`, res);
    },
  },
];
