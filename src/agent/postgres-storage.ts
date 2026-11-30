import type { Context } from '@earendil-works/chord/context';
import { apply, type Op } from '@earendil-works/chord/delta';
import type { JsonValue } from '@earendil-works/chord/json';
import {
    StorageRequestError,
    type CommitResult,
    type ConversationId,
    type ConversationQuery,
    type ConversationRecord,
    type Cursor,
    type DocumentAddress,
    type DocumentContent,
    type DocumentCopySource,
    type DocumentCreate,
    type DocumentId,
    type DocumentPoint,
    type DocumentQuery,
    type DocumentRecord,
    type EntryId,
    type EntryQuery,
    type EntryRecord,
    type Id,
    type JsonObject,
    type Page,
    type ScanOrder,
    type Seq,
    type Storage,
    type StorageWrite,
    type StoredDocument,
    type SubmissionId,
    type SubmissionQuery,
    type SubmissionRecord,
    type TaskId,
    type TaskQuery,
    type TaskRecord,
} from '@earendil-works/pi-durable';
import type { ParameterOrJSON } from 'postgres';
import type { Sql } from '../db/client';

type StoredTask = TaskRecord<JsonValue, JsonValue, JsonValue>;
type StoredEntry = { readonly entry: EntryRecord; readonly commitSeq: Seq };
type Param = ParameterOrJSON<never>;
type Queryable = {
    unsafe<Row extends object[]>(query: string, params?: Param[]): PromiseLike<Row>;
};
type EncodableValue =
    | ConversationRecord
    | EntryRecord
    | StoredTask
    | SubmissionRecord
    | DocumentRecord
    | JsonObject
    | readonly Op[];

type TableNames = {
    metadata: string;
    recordIds: string;
    conversations: string;
    entries: string;
    tasks: string;
    submissions: string;
    documents: string;
    documentRevisions: string;
};

type DocumentAction = {
    create?: DocumentCreate;
    copy?: DocumentCopySource;
    content?: DocumentContent;
    retire: boolean;
};

const transientPgCodes = new Set(['40001', '40P01', '57P01']);

function idFromNumber<I extends Id<string>>(value: number): I {
    // SAFETY: numeric IDs stored in pi-durable tables are validated safe integers from this storage's allocator.
    return value as I;
}

function seqFromNumber(value: number): Seq {
    // SAFETY: commit sequences stored in pi-durable tables are monotonic safe integers stamped by commit().
    return value as Seq;
}

function parseJson<T>(value: string): T {
    // SAFETY: stored rows are JSON written by this storage implementation for the matching record type.
    return JSON.parse(value) as T;
}

function encodeJson(value: EncodableValue): string {
    return JSON.stringify(value);
}

function encodeIndexedString(value: string): string {
    // JSON encoding keeps lone UTF-16 surrogates and NUL bytes lossless in PostgreSQL TEXT columns.
    return JSON.stringify(value);
}

function checkAbort(context: Context) {
    if (context.abortSignal?.aborted) {
        throw context.abortSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }
}

function createTables(prefix: string): TableNames {
    if (prefix !== '' && !/^[a-z_][a-z0-9_]*$/.test(prefix)) {
        throw new Error(`Invalid PostgreSQL table prefix: ${prefix}`);
    }
    return {
        metadata: `${prefix}metadata`,
        recordIds: `${prefix}record_ids`,
        conversations: `${prefix}conversations`,
        entries: `${prefix}entries`,
        tasks: `${prefix}tasks`,
        submissions: `${prefix}submissions`,
        documents: `${prefix}documents`,
        documentRevisions: `${prefix}document_revisions`,
    };
}

function scanStart(
    requested: ScanOrder | undefined,
    cursor: Cursor | undefined,
    fallback: ScanOrder,
) {
    if (requested !== undefined && requested !== 'ascending' && requested !== 'descending') {
        throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
    }
    if (cursor === undefined) {
        const order: ScanOrder = requested ?? fallback;
        const after: number | undefined = undefined;
        return { order, after };
    }

    const { after, order: stored } = cursor;
    if (typeof after !== 'number' || !Number.isSafeInteger(after)) {
        throw new StorageRequestError('Invalid storage cursor');
    }
    if (stored !== undefined && stored !== 'ascending' && stored !== 'descending') {
        throw new StorageRequestError('Invalid storage cursor');
    }

    const order: ScanOrder = stored ?? fallback;
    if (requested !== undefined && requested !== order) {
        throw new StorageRequestError(
            `The cursor continues a ${order} scan; the query asks for ${requested}`,
        );
    }
    return { order, after };
}

function cursorId(cursor: Cursor | undefined): number | undefined {
    const after = cursor?.after;
    if (after === undefined) return undefined;
    if (typeof after !== 'number' || !Number.isSafeInteger(after)) {
        throw new StorageRequestError('Invalid storage cursor');
    }
    return after;
}

function page<T extends { readonly id: number }>(
    values: T[],
    limit: number,
    order: ScanOrder = 'ascending',
): Page<T, Cursor> {
    const items = values.slice(0, limit);
    if (values.length <= limit) return { items };
    const last = items.at(-1);
    return last ? { items, next: { after: last.id, order } } : { items };
}

function scopeColumns(scope: DocumentRecord['scope']) {
    if (scope.kind === 'session') return { scopeKind: 'session', ownerId: 0 };
    if (scope.kind === 'conversation')
        return { scopeKind: 'conversation', ownerId: scope.conversationId };
    return { scopeKind: 'task', ownerId: scope.taskId };
}

function addressParts(address: DocumentAddress | DocumentCreate | DocumentRecord) {
    const scope = scopeColumns(address.scope);
    return {
        kind: encodeIndexedString(address.kind),
        ...scope,
        family: address.key !== undefined,
        keyValue: encodeIndexedString(address.key ?? ''),
    };
}

function addressColumnsKey(
    kind: string,
    scopeKind: string,
    ownerId: number,
    family: boolean,
    keyValue: string,
) {
    return JSON.stringify([kind, scopeKind, ownerId, family, keyValue]);
}

function addressKey(address: DocumentAddress | DocumentCreate | DocumentRecord) {
    const parts = addressParts(address);
    return addressColumnsKey(
        parts.kind,
        parts.scopeKind,
        parts.ownerId,
        parts.family,
        parts.keyValue,
    );
}

function isCurrentOnly(record: DocumentRecord | DocumentCreate) {
    return record.scope.kind !== 'conversation' || record.history === 'latest';
}

function isAliveAt(record: DocumentRecord, at: DocumentPoint) {
    if (at === 'current') return record.retiredAt === undefined;
    return record.createdAt <= at && (record.retiredAt === undefined || at < record.retiredAt);
}

function claimOf(write: StorageWrite): { id: number; table: string } | undefined {
    switch (write.type) {
        case 'conversation':
        case 'entry':
        case 'task':
        case 'submission':
            return { id: write.value.id, table: write.type };
        case 'document.create':
        case 'document.copy':
            return { id: write.record.id, table: 'document' };
        case 'document.change':
        case 'document.retire':
            return undefined;
    }
}

function prepareDocumentActions(writes: readonly StorageWrite[]): Map<DocumentId, DocumentAction> {
    const actions = new Map<DocumentId, DocumentAction>();

    for (const write of writes) {
        if (
            write.type !== 'document.create' &&
            write.type !== 'document.copy' &&
            write.type !== 'document.change' &&
            write.type !== 'document.retire'
        ) {
            continue;
        }

        const id =
            write.type === 'document.create' || write.type === 'document.copy'
                ? write.record.id
                : write.id;
        let action = actions.get(id);
        if (action === undefined) {
            action = { retire: false };
            actions.set(id, action);
        }

        switch (write.type) {
            case 'document.create':
                if (
                    action.create !== undefined ||
                    action.content !== undefined ||
                    action.copy !== undefined
                ) {
                    throw new Error(`Document ${id} has more than one content command`);
                }
                action.create = write.record;
                action.content = write.content;
                break;
            case 'document.copy':
                if (
                    action.create !== undefined ||
                    action.content !== undefined ||
                    action.copy !== undefined
                ) {
                    throw new Error(`Document ${id} has more than one content command`);
                }
                action.create = write.record;
                action.copy = write.source;
                break;
            case 'document.change':
                if (action.content !== undefined || action.copy !== undefined) {
                    throw new Error(`Document ${id} has more than one content command`);
                }
                action.content = write.content;
                break;
            case 'document.retire':
                if (action.retire) throw new Error(`Document ${id} is retired more than once`);
                action.retire = true;
                break;
        }
    }

    return actions;
}

function pgBigintArray(ids: readonly number[]): string {
    return `{${ids.join(',')}}`;
}

async function insertRows(
    tx: Queryable,
    table: string,
    columns: readonly string[],
    rows: readonly (readonly Param[])[],
    conflict = '',
) {
    if (rows.length === 0) return;
    const width = columns.length;
    const chunkSize = Math.max(1, Math.floor(10_000 / width));
    const names = columns.join(', ');
    for (let start = 0; start < rows.length; start += chunkSize) {
        const chunk = rows.slice(start, start + chunkSize);
        const params: Param[] = [];
        const tuples: string[] = [];
        for (const row of chunk) {
            const placeholders: string[] = [];
            for (const cell of row) {
                params.push(cell);
                placeholders.push(`$${params.length}`);
            }
            tuples.push(`(${placeholders.join(', ')})`);
        }
        await tx.unsafe(
            `INSERT INTO ${table} (${names}) VALUES ${tuples.join(', ')} ${conflict}`,
            params,
        );
    }
}

class CommitState {
    #recordIds: Map<number, string>;
    #documents: Map<DocumentId, DocumentRecord>;
    #versions: Map<DocumentId, number>;
    #current: Map<string, DocumentId | undefined>;

    constructor(
        recordIds: Map<number, string>,
        documents: Map<DocumentId, DocumentRecord>,
        versions: Map<DocumentId, number>,
        current: Map<string, DocumentId | undefined>,
    ) {
        this.#recordIds = recordIds;
        this.#documents = documents;
        this.#versions = versions;
        this.#current = current;
    }

    static async read(
        tx: Queryable,
        tables: TableNames,
        batches: readonly (readonly StorageWrite[])[],
    ) {
        const ids = new Set<number>();
        const documentIds = new Set<DocumentId>();
        const deltaIds = new Set<DocumentId>();
        const addresses = new Map<string, ReturnType<typeof addressParts>>();

        for (const writes of batches) {
            for (const write of writes) {
                const claim = claimOf(write);
                if (claim !== undefined) ids.add(claim.id);
                switch (write.type) {
                    case 'document.create':
                    case 'document.copy':
                        documentIds.add(write.record.id);
                        addresses.set(addressKey(write.record), addressParts(write.record));
                        break;
                    case 'document.change':
                        documentIds.add(write.id);
                        if (write.content.kind === 'delta') deltaIds.add(write.id);
                        break;
                    case 'document.retire':
                        documentIds.add(write.id);
                        break;
                    default:
                        break;
                }
            }
        }

        const recordIds = new Map<number, string>();
        if (ids.size > 0) {
            const rows = await tx.unsafe<{ id: string; record_type: string }[]>(
                `SELECT id, record_type FROM ${tables.recordIds} WHERE id = ANY($1::bigint[])`,
                [pgBigintArray([...ids])],
            );
            for (const row of rows) recordIds.set(Number(row.id), row.record_type);
        }

        const documents = new Map<DocumentId, DocumentRecord>();
        if (documentIds.size > 0) {
            const rows = await tx.unsafe<{ record: string }[]>(
                `SELECT record FROM ${tables.documents} WHERE id = ANY($1::bigint[])`,
                [pgBigintArray([...documentIds])],
            );
            for (const row of rows) {
                const record = parseJson<DocumentRecord>(row.record);
                documents.set(record.id, record);
            }
        }

        const versions = new Map<DocumentId, number>();
        if (deltaIds.size > 0) {
            const rows = await tx.unsafe<{ document_id: string; version: number | null }[]>(
                `SELECT requested.document_id, (
                    SELECT version FROM ${tables.documentRevisions}
                    WHERE document_id = requested.document_id ORDER BY seq DESC LIMIT 1
                ) AS version FROM UNNEST($1::bigint[]) AS requested(document_id)`,
                [pgBigintArray([...deltaIds])],
            );
            for (const row of rows) {
                if (row.version !== null) {
                    versions.set(idFromNumber<DocumentId>(Number(row.document_id)), row.version);
                }
            }
        }

        const current = new Map<string, DocumentId | undefined>();
        for (const key of addresses.keys()) current.set(key, undefined);
        if (addresses.size > 0) {
            const parts = [...addresses.values()];
            const params: Param[] = [];
            const tuples: string[] = [];
            for (const part of parts) {
                const base = params.length;
                params.push(part.kind, part.scopeKind, part.ownerId, part.family, part.keyValue);
                tuples.push(
                    `($${base + 1}::text, $${base + 2}::text, $${base + 3}::bigint, $${base + 4}::boolean, $${base + 5}::text)`,
                );
            }
            const rows = await tx.unsafe<
                {
                    id: string;
                    kind: string;
                    scope_kind: string;
                    owner_id: string;
                    family: boolean;
                    key_value: string;
                }[]
            >(
                `SELECT d.id, d.kind, d.scope_kind, d.owner_id, d.family, d.key_value
                FROM (VALUES ${tuples.join(', ')})
                    AS a(kind, scope_kind, owner_id, family, key_value)
                JOIN ${tables.documents} AS d
                    ON d.kind = a.kind AND d.scope_kind = a.scope_kind
                    AND d.owner_id = a.owner_id AND d.family = a.family AND d.key_value = a.key_value
                WHERE d.retired_at IS NULL`,
                params,
            );
            for (const row of rows) {
                current.set(
                    addressColumnsKey(
                        row.kind,
                        row.scope_kind,
                        Number(row.owner_id),
                        row.family,
                        row.key_value,
                    ),
                    idFromNumber<DocumentId>(Number(row.id)),
                );
            }
        }

        return new CommitState(recordIds, documents, versions, current);
    }

    check(writes: readonly StorageWrite[], actions: Map<DocumentId, DocumentAction>) {
        this.#checkIds(writes);
        this.#checkDocuments(actions);
    }

    apply(writes: readonly StorageWrite[], actions: Map<DocumentId, DocumentAction>, seq: Seq) {
        for (const write of writes) {
            const claim = claimOf(write);
            if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
        }
        for (const [id, action] of actions) {
            if (action.create !== undefined) {
                const record: DocumentRecord = action.retire
                    ? { ...action.create, createdAt: seq, retiredAt: seq }
                    : { ...action.create, createdAt: seq };
                this.#documents.set(id, record);
                if (!action.retire) this.#current.set(addressKey(record), id);
            } else if (action.retire) {
                const existing = this.#documents.get(id)!;
                const record: DocumentRecord = { ...existing, retiredAt: seq };
                this.#documents.set(id, record);
                const key = addressKey(record);
                if (this.#current.get(key) === id) this.#current.set(key, undefined);
            }
            if (action.content !== undefined) this.#versions.set(id, action.content.version);
        }
    }

    document(id: DocumentId) {
        return this.#documents.get(id)!;
    }

    #checkIds(writes: readonly StorageWrite[]) {
        const claimed = new Map<number, string>();
        for (const write of writes) {
            const claim = claimOf(write);
            if (claim === undefined) continue;
            const { id, table } = claim;
            const existing = this.#recordIds.get(id);
            const earlier = claimed.get(id);
            if (table === 'conversation' || table === 'entry' || table === 'document') {
                if (existing !== undefined)
                    throw new Error(`ID ${id} already belongs to ${existing}`);
                if (earlier !== undefined) throw new Error(`ID ${id} is written more than once`);
            } else {
                if (existing !== undefined && existing !== table) {
                    throw new Error(`ID ${id} already belongs to ${existing}`);
                }
                if (earlier !== undefined && earlier !== table) {
                    throw new Error(`ID ${id} is written as two record types`);
                }
            }
            claimed.set(id, table);
        }
    }

    #checkDocuments(actions: Map<DocumentId, DocumentAction>) {
        const liveCounts = new Map<string, number>();
        for (const [id, action] of actions) {
            if (action.copy !== undefined && actions.has(action.copy.id)) {
                throw new Error(`Document copy ${id} source is changed in the copy batch`);
            }
            const existing = this.#documents.get(id);
            if (action.create === undefined && existing === undefined) {
                throw new Error(`Unknown document: ${id}`);
            }
            if (action.create !== undefined && existing !== undefined) {
                throw new Error(`Document ${id} already exists`);
            }
            if (existing?.retiredAt !== undefined) throw new Error(`Document ${id} is retired`);
            if (action.content?.kind === 'delta') {
                const previous = this.#versions.get(id);
                if (previous === undefined) throw new Error(`Document ${id} delta has no base`);
                if (previous !== action.content.version) {
                    throw new Error(`Document ${id} version transition requires a base`);
                }
            }
            if (action.create === undefined && !action.retire) continue;
            const key = addressKey((action.create ?? existing)!);
            let live = liveCounts.get(key);
            if (live === undefined) live = this.#current.get(key) === undefined ? 0 : 1;
            if (action.retire && existing !== undefined) live--;
            if (action.create !== undefined && !action.retire) live++;
            liveCounts.set(key, live);
        }
        for (const live of liveCounts.values()) {
            if (live > 1) throw new Error('Document address already has a current incarnation');
        }
    }
}

class PendingWrites {
    #recordIds = new Map<number, string>();
    #conversations: ConversationRecord[] = [];
    #entries: { entry: EntryRecord; seq: Seq }[] = [];
    #tasks = new Map<TaskId, StoredTask>();
    #submissions = new Map<SubmissionId, SubmissionRecord>();
    #documents = new Map<DocumentId, DocumentRecord>();
    #cleared = new Set<DocumentId>();
    #revisions = new Map<
        DocumentId,
        {
            documentId: DocumentId;
            seq: Seq;
            kind: 'base' | 'delta';
            version: number;
            content: string;
        }[]
    >();

    add(
        writes: readonly StorageWrite[],
        actions: Map<DocumentId, DocumentAction>,
        seq: Seq,
        state: CommitState,
    ) {
        for (const write of writes) {
            const claim = claimOf(write);
            if (claim !== undefined) this.#recordIds.set(claim.id, claim.table);
            if (write.type === 'conversation') this.#conversations.push(write.value);
            else if (write.type === 'entry') this.#entries.push({ entry: write.value, seq });
            else if (write.type === 'task') this.#tasks.set(write.value.id, write.value);
            else if (write.type === 'submission')
                this.#submissions.set(write.value.id, write.value);
        }
        for (const [id, action] of actions) {
            const record = state.document(id);
            if (action.create !== undefined || action.retire) this.#documents.set(id, record);
            const content = action.content;
            if (content !== undefined) {
                if (content.kind === 'base' && isCurrentOnly(record)) this.#clear(id);
                const encoded =
                    content.kind === 'base' ? encodeJson(content.value) : encodeJson(content.ops);
                const list = this.#revisions.get(id) ?? [];
                list.push({
                    documentId: id,
                    seq,
                    kind: content.kind,
                    version: content.version,
                    content: encoded,
                });
                this.#revisions.set(id, list);
            }
            if (action.retire && isCurrentOnly(record)) this.#clear(id);
        }
    }

    #clear(id: DocumentId) {
        this.#cleared.add(id);
        this.#revisions.delete(id);
    }

    async flush(tx: Queryable, tables: TableNames) {
        await insertRows(
            tx,
            tables.recordIds,
            ['id', 'record_type'],
            [...this.#recordIds.entries()].map(([id, type]) => [id, type]),
            'ON CONFLICT (id) DO NOTHING',
        );
        await insertRows(
            tx,
            tables.conversations,
            ['id', 'owner_conversation_id', 'owner_task_id', 'record'],
            this.#conversations.map((item) => [
                item.id,
                item.owner?.conversationId ?? null,
                item.owner?.taskId ?? null,
                encodeJson(item),
            ]),
        );
        await insertRows(
            tx,
            tables.entries,
            ['id', 'conversation_id', 'head', 'commit_seq', 'record'],
            this.#entries.map(({ entry, seq }) => [
                entry.id,
                entry.conversationId,
                entry.head ?? null,
                seq,
                encodeJson(entry),
            ]),
        );
        await insertRows(
            tx,
            tables.tasks,
            ['id', 'conversation_id', 'kind', 'status', 'abort_requested', 'background', 'record'],
            [...this.#tasks.values()].map((item) => [
                item.id,
                item.conversationId,
                encodeIndexedString(item.kind),
                item.state.status,
                item.abortRequested,
                item.background,
                encodeJson(item),
            ]),
            `ON CONFLICT (id) DO UPDATE SET
                conversation_id = EXCLUDED.conversation_id,
                kind = EXCLUDED.kind,
                status = EXCLUDED.status,
                abort_requested = EXCLUDED.abort_requested,
                background = EXCLUDED.background,
                record = EXCLUDED.record`,
        );
        await insertRows(
            tx,
            tables.submissions,
            ['id', 'conversation_id', 'request_id', 'status', 'record'],
            [...this.#submissions.values()].map((item) => [
                item.id,
                item.conversationId,
                item.requestId === undefined ? null : encodeIndexedString(item.requestId),
                item.status,
                encodeJson(item),
            ]),
            `ON CONFLICT (id) DO UPDATE SET
                conversation_id = EXCLUDED.conversation_id,
                request_id = EXCLUDED.request_id,
                status = EXCLUDED.status,
                record = EXCLUDED.record`,
        );
        await insertRows(
            tx,
            tables.documents,
            [
                'id',
                'kind',
                'family',
                'key_value',
                'scope_kind',
                'owner_id',
                'created_at',
                'retired_at',
                'record',
            ],
            [...this.#documents.values()].map((item) => {
                const parts = addressParts(item);
                return [
                    item.id,
                    parts.kind,
                    parts.family,
                    parts.keyValue,
                    parts.scopeKind,
                    parts.ownerId,
                    item.createdAt,
                    item.retiredAt ?? null,
                    encodeJson(item),
                ];
            }),
            `ON CONFLICT (id) DO UPDATE SET
                retired_at = EXCLUDED.retired_at,
                record = EXCLUDED.record`,
        );
        if (this.#cleared.size > 0) {
            await tx.unsafe(
                `DELETE FROM ${tables.documentRevisions} WHERE document_id = ANY($1::bigint[])`,
                [pgBigintArray([...this.#cleared])],
            );
        }
        const revisions = [...this.#revisions.values()].flat();
        await insertRows(
            tx,
            tables.documentRevisions,
            ['document_id', 'seq', 'kind', 'version', 'content'],
            revisions.map((rev) => [rev.documentId, rev.seq, rev.kind, rev.version, rev.content]),
        );

        this.#recordIds.clear();
        this.#conversations.length = 0;
        this.#entries.length = 0;
        this.#tasks.clear();
        this.#submissions.clear();
        this.#documents.clear();
        this.#cleared.clear();
        this.#revisions.clear();
    }
}

function isTransientPgError(error: Error): boolean {
    const code = 'code' in error ? String(error.code) : '';
    return transientPgCodes.has(code) || code === 'ECONNRESET';
}

export type PostgresStorageOptions = {
    prefix?: string;
    ownClient?: boolean;
};

/** PostgreSQL implementation of pi-durable's Storage contract. */
export class PostgresStorage implements Storage {
    readonly #sql: Sql;
    readonly #tables: TableNames;
    readonly #ownClient: boolean;
    #nextId: number;
    #closed = false;
    #closing?: Promise<void>;
    #admittedReads = 0;
    #readsDrained?: () => void;

    private constructor(sql: Sql, tables: TableNames, nextId: number, ownClient: boolean) {
        this.#sql = sql;
        this.#tables = tables;
        this.#nextId = nextId;
        this.#ownClient = ownClient;
    }

    static async open(sql: Sql, options: PostgresStorageOptions = {}): Promise<PostgresStorage> {
        const tables = createTables(options.prefix ?? 'pi_');
        const ownClient = options.ownClient === true;
        try {
            let metadata: { next_id: string; next_seq: string } | undefined;
            try {
                [metadata] = await sql.unsafe<{ next_id: string; next_seq: string }[]>(
                    `SELECT next_id, next_seq FROM ${tables.metadata} WHERE singleton = 1`,
                );
            } catch (error) {
                const code = error instanceof Error && 'code' in error ? String(error.code) : '';
                if (code !== '42P01') throw error;
            }
            if (!metadata) {
                await ensureSchema(sql, tables);
                [metadata] = await sql.unsafe<{ next_id: string; next_seq: string }[]>(
                    `SELECT next_id, next_seq FROM ${tables.metadata} WHERE singleton = 1`,
                );
            }
            if (!metadata) throw new Error('Durable PostgreSQL metadata is missing');
            return new PostgresStorage(sql, tables, Number(metadata.next_id), ownClient);
        } catch (error) {
            if (ownClient) {
                try {
                    await sql.end();
                } catch {
                    // Preserve the initialization failure.
                }
            }
            throw error;
        }
    }

    async commit(
        batches: readonly (readonly StorageWrite[])[],
        receive: (index: number, seq: Seq) => void,
        _context: Context,
    ): Promise<CommitResult> {
        this.#assertOpen();
        for (let attempt = 0; ; attempt++) {
            const seqs: Seq[] = [];
            let refused: { error: unknown } | undefined;
            let candidateNextId = this.#nextId;
            try {
                await this.#sql.begin(async (tx) => {
                    const [metadata] = await tx.unsafe<{ next_id: string; next_seq: string }[]>(
                        `SELECT next_id, next_seq FROM ${this.#tables.metadata} WHERE singleton = 1 FOR UPDATE`,
                    );
                    if (!metadata) throw new Error('Durable PostgreSQL metadata is missing');
                    let next = Number(metadata.next_seq);
                    const state = await CommitState.read(tx, this.#tables, batches);
                    const pending = new PendingWrites();

                    for (const writes of batches) {
                        const checked = await this.#checkBatch(tx, state, pending, writes);
                        if ('refused' in checked) {
                            refused = { error: checked.refused };
                            break;
                        }
                        const seq = seqFromNumber(next++);
                        state.apply(writes, checked.actions, seq);
                        pending.add(writes, checked.actions, seq, state);
                        seqs.push(seq);
                        candidateNextId = Math.max(candidateNextId, this.#candidateNextId(writes));
                    }

                    await pending.flush(tx, this.#tables);
                    if (seqs.length > 0) {
                        await tx.unsafe(
                            `UPDATE ${this.#tables.metadata} SET next_id = $1, next_seq = $2 WHERE singleton = 1`,
                            [Math.max(Number(metadata.next_id), candidateNextId), next],
                        );
                    }
                });
                this.#nextId = Math.max(this.#nextId, candidateNextId);
                for (const [index, seq] of seqs.entries()) receive(index, seq);
                return refused === undefined
                    ? { stored: seqs.length }
                    : { stored: seqs.length, refused: refused.error };
            } catch (error) {
                if (
                    attempt < 2 &&
                    error instanceof Error &&
                    isTransientPgError(error) &&
                    !this.#closed
                ) {
                    await Bun.sleep(25 * (attempt + 1));
                    continue;
                }
                throw error;
            }
        }
    }

    async mintId<I extends Id<string>>(): Promise<I> {
        this.#assertOpen();
        if (!Number.isSafeInteger(this.#nextId)) throw new Error('ID space is exhausted');
        return idFromNumber<I>(this.#nextId++);
    }

    async conversation(
        id: ConversationId,
        context: Context,
    ): Promise<ConversationRecord | undefined> {
        this.#assertOpen();
        checkAbort(context);
        return this.#readConversation(this.#sql, id);
    }

    async scanConversations(
        query: ConversationQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<ConversationRecord, Cursor>> {
        this.#assertOpen();
        checkAbort(context);
        const start = scanStart(query.order, cursor, 'ascending');
        const params: Param[] = [
            start.order === 'ascending'
                ? (start.after ?? -1)
                : (start.after ?? Number.MAX_SAFE_INTEGER),
        ];
        const clauses = [start.order === 'ascending' ? 'id > $1' : 'id < $1'];
        if (query.ownerConversationId !== undefined) {
            params.push(query.ownerConversationId);
            clauses.push(`owner_conversation_id = $${params.length}`);
        }
        if (query.ownerTaskId !== undefined) {
            params.push(query.ownerTaskId);
            clauses.push(`owner_task_id = $${params.length}`);
        }
        params.push(limit + 1);
        const direction = start.order === 'ascending' ? 'ASC' : 'DESC';
        const rows = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.conversations} WHERE ${clauses.join(' AND ')} ORDER BY id ${direction} LIMIT $${params.length}`,
            params,
        );
        return page(
            rows.map((row) => parseJson<ConversationRecord>(row.record)),
            limit,
            start.order,
        );
    }

    entry(id: EntryId, context: Context): Promise<StoredEntry | undefined>;
    entry(
        conversationId: ConversationId,
        id: EntryId,
        context: Context,
    ): Promise<StoredEntry | undefined>;
    entry(
        idOrConversationId: ConversationId | EntryId,
        idOrContext: EntryId | Context,
        context?: Context,
    ): Promise<StoredEntry | undefined> {
        const ctx = context ?? (typeof idOrContext === 'number' ? undefined : idOrContext);
        if (!ctx) throw new StorageRequestError('Missing read context');
        return this.#admitRead(ctx, () =>
            this.#readEntry(idOrConversationId, idOrContext, context),
        );
    }

    findLatestHeadMarker(
        conversationId: ConversationId,
        atOrBeforeEntryId: EntryId | undefined,
        context: Context,
    ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
        return this.#admitRead(context, () =>
            this.#readLatestHeadMarker(conversationId, atOrBeforeEntryId),
        );
    }

    scanEntries(
        query: EntryQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<EntryRecord, Cursor>> {
        return this.#admitRead(context, () => this.#readEntries(query, limit, cursor));
    }

    async task(id: TaskId, context: Context): Promise<StoredTask | undefined> {
        this.#assertOpen();
        checkAbort(context);
        const [row] = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.tasks} WHERE id = $1`,
            [id],
        );
        return row ? parseJson<StoredTask>(row.record) : undefined;
    }

    async scanTasks(
        query: TaskQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<StoredTask, Cursor>> {
        this.#assertOpen();
        checkAbort(context);

        const start = scanStart(query.order, cursor, 'ascending');
        const params: Param[] = [
            start.order === 'ascending'
                ? (start.after ?? -1)
                : (start.after ?? Number.MAX_SAFE_INTEGER),
        ];
        const clauses = [start.order === 'ascending' ? 'id > $1' : 'id < $1'];

        if (query.conversationId !== undefined) {
            params.push(query.conversationId);
            clauses.push(`conversation_id = $${params.length}`);
        }
        if (query.kind !== undefined) {
            params.push(encodeIndexedString(query.kind));
            clauses.push(`kind = $${params.length}`);
        }
        if (query.status !== undefined) {
            params.push(query.status);
            clauses.push(`status = $${params.length}`);
        }
        if (query.abortRequested !== undefined) {
            params.push(query.abortRequested);
            clauses.push(`abort_requested = $${params.length}`);
        }
        if (query.background !== undefined) {
            params.push(query.background);
            clauses.push(`background = $${params.length}`);
        }

        params.push(limit + 1);
        const direction = start.order === 'ascending' ? 'ASC' : 'DESC';
        const rows = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.tasks} WHERE ${clauses.join(' AND ')} ORDER BY id ${direction} LIMIT $${params.length}`,
            params,
        );
        return page(
            rows.map((row) => parseJson<StoredTask>(row.record)),
            limit,
            start.order,
        );
    }

    async submission(id: SubmissionId, context: Context): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();
        checkAbort(context);
        const [row] = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.submissions} WHERE id = $1`,
            [id],
        );
        return row ? parseJson<SubmissionRecord>(row.record) : undefined;
    }

    async scanSubmissions(
        query: SubmissionQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<SubmissionRecord, Cursor>> {
        this.#assertOpen();
        checkAbort(context);
        const start = scanStart(query.order, cursor, 'ascending');
        const params: Param[] = [
            start.order === 'ascending'
                ? (start.after ?? -1)
                : (start.after ?? Number.MAX_SAFE_INTEGER),
        ];
        const clauses = [start.order === 'ascending' ? 'id > $1' : 'id < $1'];
        if (query.conversationId !== undefined) {
            params.push(query.conversationId);
            clauses.push(`conversation_id = $${params.length}`);
        }
        if (query.status !== undefined) {
            params.push(query.status);
            clauses.push(`status = $${params.length}`);
        }
        params.push(limit + 1);
        const direction = start.order === 'ascending' ? 'ASC' : 'DESC';
        const rows = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.submissions} WHERE ${clauses.join(' AND ')} ORDER BY id ${direction} LIMIT $${params.length}`,
            params,
        );
        return page(
            rows.map((row) => parseJson<SubmissionRecord>(row.record)),
            limit,
            start.order,
        );
    }

    async submissionByRequest(
        conversationId: ConversationId,
        requestId: string,
        context: Context,
    ): Promise<SubmissionRecord | undefined> {
        this.#assertOpen();
        checkAbort(context);
        const [row] = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.submissions} WHERE conversation_id = $1 AND request_id = $2`,
            [conversationId, encodeIndexedString(requestId)],
        );
        return row ? parseJson<SubmissionRecord>(row.record) : undefined;
    }

    async findDocument(
        address: DocumentAddress,
        at: DocumentPoint,
        context: Context,
    ): Promise<DocumentRecord | undefined> {
        this.#assertOpen();
        checkAbort(context);
        const parts = addressParts(address);
        const params: Param[] = [
            parts.kind,
            parts.scopeKind,
            parts.ownerId,
            parts.family,
            parts.keyValue,
        ];
        let sql: string;
        if (at === 'current') {
            sql = `SELECT record FROM ${this.#tables.documents}
                WHERE kind = $1 AND scope_kind = $2 AND owner_id = $3 AND family = $4 AND key_value = $5
                AND retired_at IS NULL ORDER BY created_at DESC LIMIT 1`;
        } else {
            params.push(at);
            sql = `SELECT record FROM ${this.#tables.documents}
                WHERE kind = $1 AND scope_kind = $2 AND owner_id = $3 AND family = $4 AND key_value = $5
                AND created_at <= $6 AND (retired_at IS NULL OR retired_at > $6)
                ORDER BY created_at DESC LIMIT 1`;
        }
        const [row] = await this.#sql.unsafe<{ record: string }[]>(sql, params);
        return row ? parseJson<DocumentRecord>(row.record) : undefined;
    }

    document(
        id: DocumentId,
        at: DocumentPoint,
        context: Context,
    ): Promise<StoredDocument | undefined> {
        return this.#admitRead(context, () =>
            this.#sql.begin('ISOLATION LEVEL REPEATABLE READ READ ONLY', (tx) =>
                this.#materializeDocument(tx, id, at),
            ),
        );
    }

    async scanDocuments(
        query: DocumentQuery,
        limit: number,
        cursor: Cursor | undefined,
        context: Context,
    ): Promise<Page<DocumentRecord, Cursor>> {
        this.#assertOpen();
        checkAbort(context);
        const scope = scopeColumns(query.scope);
        const params: Param[] = [scope.scopeKind, scope.ownerId, cursorId(cursor) ?? -1];
        const clauses = ['scope_kind = $1', 'owner_id = $2', 'id > $3'];
        if (query.kind !== undefined) {
            params.push(encodeIndexedString(query.kind));
            clauses.push(`kind = $${params.length}`);
        }
        if (query.at === 'current') {
            clauses.push('retired_at IS NULL');
        } else {
            params.push(query.at);
            const atParam = `$${params.length}`;
            clauses.push(
                `created_at <= ${atParam}`,
                `(retired_at IS NULL OR retired_at > ${atParam})`,
            );
        }
        params.push(limit + 1);
        const rows = await this.#sql.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.documents} WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT $${params.length}`,
            params,
        );
        return page(
            rows.map((row) => parseJson<DocumentRecord>(row.record)),
            limit,
        );
    }

    close(_context: Context): Promise<void> {
        if (this.#closing === undefined) {
            this.#closed = true;
            this.#closing = this.#drainAndClose();
        }
        return this.#closing;
    }

    async #drainAndClose() {
        if (this.#admittedReads > 0) {
            await new Promise<void>((resolve) => {
                this.#readsDrained = resolve;
            });
        }
        if (this.#ownClient) await this.#sql.end();
    }

    async #admitRead<T>(context: Context, read: () => Promise<T>): Promise<T> {
        this.#assertOpen();
        checkAbort(context);
        this.#admittedReads++;
        try {
            return await read();
        } finally {
            if (--this.#admittedReads === 0) this.#readsDrained?.();
        }
    }

    async #readConversation(tx: Queryable, id: ConversationId) {
        const [row] = await tx.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.conversations} WHERE id = $1`,
            [id],
        );
        return row ? parseJson<ConversationRecord>(row.record) : undefined;
    }

    async #readEntry(
        idOrConversationId: ConversationId | EntryId,
        idOrContext: EntryId | Context,
        context?: Context,
    ): Promise<StoredEntry | undefined> {
        const id =
            context === undefined
                ? idFromNumber<EntryId>(idOrConversationId)
                : typeof idOrContext === 'number'
                  ? idFromNumber<EntryId>(idOrContext)
                  : undefined;
        if (id === undefined) throw new StorageRequestError('Storage.entry() requires an entry ID');

        let conversation: ConversationRecord | undefined;
        if (context !== undefined) {
            const conversationId = idFromNumber<ConversationId>(idOrConversationId);
            conversation = await this.#readConversation(this.#sql, conversationId);
            if (!conversation) {
                throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
            }
        }
        const [row] = await this.#sql.unsafe<{ record: string; commit_seq: string }[]>(
            `SELECT record, commit_seq FROM ${this.#tables.entries} WHERE id = $1`,
            [id],
        );
        if (!row) return undefined;
        const entry = parseJson<EntryRecord>(row.record);
        if (conversation !== undefined) {
            let upperEntryId = Number.POSITIVE_INFINITY;
            while (conversation.id !== entry.conversationId) {
                if (conversation.parent === undefined) return undefined;
                upperEntryId = Math.min(upperEntryId, conversation.parent.at);
                conversation = await this.#readConversation(
                    this.#sql,
                    conversation.parent.conversationId,
                );
                if (!conversation) return undefined;
            }
            if (entry.id > upperEntryId) return undefined;
        }
        return { entry, commitSeq: seqFromNumber(Number(row.commit_seq)) };
    }

    async #readLatestHeadMarker(
        conversationId: ConversationId,
        atOrBeforeEntryId: EntryId | undefined,
    ): Promise<(EntryRecord & { readonly head: EntryId }) | undefined> {
        let conversation = await this.#readConversation(this.#sql, conversationId);
        if (!conversation) {
            throw new StorageRequestError(`Unknown conversation: ${conversationId}`);
        }
        let upper = atOrBeforeEntryId;
        while (conversation) {
            const rows =
                upper === undefined
                    ? await this.#sql.unsafe<{ record: string }[]>(
                          `SELECT record FROM ${this.#tables.entries} WHERE conversation_id = $1 AND head IS NOT NULL ORDER BY id DESC LIMIT 1`,
                          [conversation.id],
                      )
                    : await this.#sql.unsafe<{ record: string }[]>(
                          `SELECT record FROM ${this.#tables.entries} WHERE conversation_id = $1 AND head IS NOT NULL AND id <= $2 ORDER BY id DESC LIMIT 1`,
                          [conversation.id, upper],
                      );
            if (rows[0]) {
                return parseJson<EntryRecord & { readonly head: EntryId }>(rows[0].record);
            }
            if (conversation.parent === undefined) return undefined;
            upper =
                upper === undefined
                    ? conversation.parent.at
                    : idFromNumber<EntryId>(Math.min(upper, conversation.parent.at));
            conversation = await this.#readConversation(
                this.#sql,
                conversation.parent.conversationId,
            );
        }
        return undefined;
    }

    async #readEntries(
        query: EntryQuery,
        limit: number,
        cursor: Cursor | undefined,
    ): Promise<Page<EntryRecord, Cursor>> {
        const { order, after } = scanStart(query.order, cursor, 'descending');
        if (order === 'ascending') return this.#readEntriesAscending(query, limit, after);

        let conversation = await this.#readConversation(this.#sql, query.conversationId);
        if (!conversation) {
            throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
        }
        let upper: number | undefined = query.maxEntryId;
        if (after !== undefined) upper = Math.min(upper ?? Number.MAX_SAFE_INTEGER, after - 1);
        const values: EntryRecord[] = [];
        while (conversation) {
            const params: Param[] = [conversation.id];
            const clauses = ['conversation_id = $1'];
            if (query.minEntryId !== undefined) {
                params.push(query.minEntryId);
                clauses.push(`id >= $${params.length}`);
            }
            if (upper !== undefined) {
                params.push(upper);
                clauses.push(`id <= $${params.length}`);
            }
            params.push(limit + 1 - values.length);
            const rows = await this.#sql.unsafe<{ record: string }[]>(
                `SELECT record FROM ${this.#tables.entries} WHERE ${clauses.join(' AND ')} ORDER BY id DESC LIMIT $${params.length}`,
                params,
            );
            values.push(...rows.map((row) => parseJson<EntryRecord>(row.record)));
            if (values.length > limit || conversation.parent === undefined) break;
            upper =
                upper === undefined
                    ? conversation.parent.at
                    : Math.min(upper, conversation.parent.at);
            if (query.minEntryId !== undefined && upper < query.minEntryId) break;
            conversation = await this.#readConversation(
                this.#sql,
                conversation.parent.conversationId,
            );
        }
        return page(values, limit, 'descending');
    }

    async #readEntriesAscending(
        query: EntryQuery,
        limit: number,
        after: number | undefined,
    ): Promise<Page<EntryRecord, Cursor>> {
        const segments: { conversationId: ConversationId; upper: number | undefined }[] = [];
        let conversation = await this.#readConversation(this.#sql, query.conversationId);
        if (!conversation) {
            throw new StorageRequestError(`Unknown conversation: ${query.conversationId}`);
        }

        let upper: number | undefined = query.maxEntryId;
        while (conversation) {
            segments.push({ conversationId: conversation.id, upper });
            if (conversation.parent === undefined) break;
            upper =
                upper === undefined
                    ? conversation.parent.at
                    : Math.min(upper, conversation.parent.at);
            if (query.minEntryId !== undefined && upper < query.minEntryId) break;
            conversation = await this.#readConversation(
                this.#sql,
                conversation.parent.conversationId,
            );
        }

        let lower: number | undefined = query.minEntryId;
        if (after !== undefined) lower = Math.max(lower ?? after + 1, after + 1);
        const values: EntryRecord[] = [];
        for (const segment of segments.reverse()) {
            const params: Param[] = [segment.conversationId];
            const clauses = ['conversation_id = $1'];
            if (lower !== undefined) {
                params.push(lower);
                clauses.push(`id >= $${params.length}`);
            }
            if (segment.upper !== undefined) {
                params.push(segment.upper);
                clauses.push(`id <= $${params.length}`);
            }
            params.push(limit + 1 - values.length);
            const rows = await this.#sql.unsafe<{ record: string }[]>(
                `SELECT record FROM ${this.#tables.entries} WHERE ${clauses.join(' AND ')} ORDER BY id ASC LIMIT $${params.length}`,
                params,
            );
            values.push(...rows.map((row) => parseJson<EntryRecord>(row.record)));
            if (values.length > limit) break;
        }

        return page(values, limit, 'ascending');
    }

    async #materializeDocument(
        tx: Queryable,
        id: DocumentId,
        at: DocumentPoint,
    ): Promise<StoredDocument | undefined> {
        const [row] = await tx.unsafe<{ record: string }[]>(
            `SELECT record FROM ${this.#tables.documents} WHERE id = $1`,
            [id],
        );
        if (!row) return undefined;
        const record = parseJson<DocumentRecord>(row.record);
        if (at !== 'current' && isCurrentOnly(record)) {
            throw new StorageRequestError(`Document ${id} does not retain historical content`);
        }
        if (!isAliveAt(record, at)) return undefined;
        const upper = at === 'current' ? Number.MAX_SAFE_INTEGER : at;
        const [base] = await tx.unsafe<
            { seq: string; kind: string; version: number; content: string }[]
        >(
            `SELECT seq, kind, version, content FROM ${this.#tables.documentRevisions}
            WHERE document_id = $1 AND kind = 'base' AND seq <= $2 ORDER BY seq DESC LIMIT 1`,
            [id, upper],
        );
        if (!base) throw new Error(`Document ${id} is missing a required base`);
        let value = parseJson<JsonObject>(base.content);
        const tail = await tx.unsafe<
            { seq: string; kind: string; version: number; content: string }[]
        >(
            `SELECT seq, kind, version, content FROM ${this.#tables.documentRevisions}
            WHERE document_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq ASC`,
            [id, Number(base.seq), upper],
        );
        for (const revision of tail) {
            if (revision.kind !== 'delta' || revision.version !== base.version) {
                throw new Error(`Document ${id} crosses a stored version boundary without a base`);
            }
            // SAFETY: apply() preserves the JSON object root shape of durable documents.
            value = apply(value, parseJson<Op[]>(revision.content)) as JsonObject;
        }
        return { record, version: base.version, value, deltasSinceBase: tail.length };
    }

    async #checkBatch(
        tx: Queryable,
        state: CommitState,
        pending: PendingWrites,
        writes: readonly StorageWrite[],
    ): Promise<{ actions: Map<DocumentId, DocumentAction> } | { refused: unknown }> {
        let actions: Map<DocumentId, DocumentAction>;
        try {
            actions = prepareDocumentActions(writes);
            state.check(writes, actions);
        } catch (error) {
            return { refused: error };
        }
        if (![...actions.values()].some((action) => action.copy !== undefined)) {
            return { actions };
        }

        await pending.flush(tx, this.#tables);
        let dbFailed = false;
        const watched: Queryable = {
            async unsafe<Row extends object[]>(query: string, params?: Param[]): Promise<Row> {
                try {
                    return await tx.unsafe<Row>(query, params);
                } catch (error) {
                    dbFailed = true;
                    throw error;
                }
            },
        };

        try {
            for (const [id, action] of actions) {
                if (action.copy === undefined) continue;
                try {
                    const stored = await this.#materializeDocument(
                        watched,
                        action.copy.id,
                        action.copy.at,
                    );
                    if (!stored) {
                        throw new Error(`Fork source document ${action.copy.id} cannot be read`);
                    }
                    const create = action.create!;
                    if (
                        stored.record.scope.kind !== 'conversation' ||
                        create.scope.kind !== 'conversation' ||
                        stored.record.kind !== create.kind ||
                        stored.record.key !== create.key ||
                        stored.record.history !== create.history ||
                        stored.record.fork !== create.fork
                    ) {
                        throw new Error(
                            `Fork source document ${action.copy.id} does not match the copied record`,
                        );
                    }
                    action.content = {
                        kind: 'base',
                        version: stored.version,
                        value: stored.value,
                    };
                } catch (error) {
                    if (dbFailed) throw error;
                    throw new Error(`Document copy ${id} was rejected`, { cause: error });
                }
            }
        } catch (error) {
            if (dbFailed) throw error;
            return { refused: error };
        }

        return { actions };
    }

    #candidateNextId(writes: readonly StorageWrite[]) {
        let nextId = this.#nextId;
        for (const write of writes) {
            const id = claimOf(write)?.id;
            if (id !== undefined) nextId = Math.max(nextId, id + 1);
        }
        return nextId;
    }

    #assertOpen() {
        if (this.#closed) throw new Error('PostgresStorage is closed');
    }
}

async function ensureSchema(sql: Sql, tables: TableNames) {
    const statements = [
        `CREATE TABLE IF NOT EXISTS ${tables.metadata} (
            singleton integer PRIMARY KEY NOT NULL CHECK (singleton = 1),
            next_id bigint NOT NULL,
            next_seq bigint NOT NULL
        )`,
        `INSERT INTO ${tables.metadata} (singleton, next_id, next_seq) VALUES (1, 2, 1) ON CONFLICT (singleton) DO NOTHING`,
        `CREATE TABLE IF NOT EXISTS ${tables.recordIds} (
            id bigint PRIMARY KEY NOT NULL,
            record_type text NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document'))
        )`,
        `CREATE TABLE IF NOT EXISTS ${tables.conversations} (
            id bigint PRIMARY KEY NOT NULL,
            owner_conversation_id bigint,
            owner_task_id bigint,
            record text NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.conversations}_by_owner_conversation ON ${tables.conversations} (owner_conversation_id, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.conversations}_by_owner_task ON ${tables.conversations} (owner_task_id, id)`,
        `CREATE TABLE IF NOT EXISTS ${tables.entries} (
            id bigint PRIMARY KEY NOT NULL,
            conversation_id bigint NOT NULL,
            head bigint,
            commit_seq bigint NOT NULL,
            record text NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.entries}_by_conversation ON ${tables.entries} (conversation_id, id DESC)`,
        `CREATE INDEX IF NOT EXISTS ${tables.entries}_heads_by_conversation ON ${tables.entries} (conversation_id, id DESC) WHERE head IS NOT NULL`,
        `CREATE TABLE IF NOT EXISTS ${tables.tasks} (
            id bigint PRIMARY KEY NOT NULL,
            conversation_id bigint NOT NULL,
            kind text NOT NULL,
            status text NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
            abort_requested boolean NOT NULL,
            background boolean NOT NULL,
            record text NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.tasks}_by_status ON ${tables.tasks} (status, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.tasks}_by_conversation ON ${tables.tasks} (conversation_id, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.tasks}_by_kind ON ${tables.tasks} (kind, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.tasks}_by_abort_requested ON ${tables.tasks} (abort_requested, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.tasks}_by_background ON ${tables.tasks} (background, id)`,
        `CREATE TABLE IF NOT EXISTS ${tables.submissions} (
            id bigint PRIMARY KEY NOT NULL,
            conversation_id bigint NOT NULL,
            request_id text,
            status text NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
            record text NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.submissions}_by_request ON ${tables.submissions} (conversation_id, request_id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.submissions}_by_conversation ON ${tables.submissions} (conversation_id, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.submissions}_by_status ON ${tables.submissions} (status, id)`,
        `CREATE TABLE IF NOT EXISTS ${tables.documents} (
            id bigint PRIMARY KEY NOT NULL,
            kind text NOT NULL,
            family boolean NOT NULL,
            key_value text NOT NULL,
            scope_kind text NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
            owner_id bigint NOT NULL,
            created_at bigint NOT NULL,
            retired_at bigint,
            record text NOT NULL
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.documents}_by_address ON ${tables.documents} (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at)`,
        `CREATE INDEX IF NOT EXISTS ${tables.documents}_by_scope ON ${tables.documents} (scope_kind, owner_id, id)`,
        `CREATE INDEX IF NOT EXISTS ${tables.documents}_by_scope_kind ON ${tables.documents} (scope_kind, owner_id, kind, id)`,
        `CREATE TABLE IF NOT EXISTS ${tables.documentRevisions} (
            document_id bigint NOT NULL,
            seq bigint NOT NULL,
            kind text NOT NULL CHECK (kind IN ('base', 'delta')),
            version integer NOT NULL,
            content text NOT NULL,
            PRIMARY KEY (document_id, seq)
        )`,
        `CREATE INDEX IF NOT EXISTS ${tables.documentRevisions}_by_kind ON ${tables.documentRevisions} (document_id, kind, seq DESC)`,
    ];

    await sql.begin(async (tx) => {
        for (const statement of statements) {
            await tx.unsafe(statement);
        }
    });
}
