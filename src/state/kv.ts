import type { IIIClient } from 'iii-sdk'
import { KV, OBSERVATION_REFERENCE_ROW_SCOPES } from './schema.js'
import { inObservationRecovery, withObservationWrite } from './observation-write.js'
import { hasActiveGraphWritePlan, permitsGraphPlanAccess, validateGraphWriteIntent, waitForGraphWritePlan } from './graph-write-plan.js'

import { withKeyedLock } from './keyed-mutex.js'
import { decodeCursor, encodeCursor } from './list-query.js'
import { resolveGraphScope, notifyGraphGenerationChange } from './graph-generation.js'
import { canReconcileGraphWrite, ensureGraphConsistency, noteGraphSnapshotWrite } from './graph-consistency.js'
import { withGraphIndexMutation, withGraphSnapshotIndexBarrier, withGraphSnapshotUnknownMutation } from './graph-retrieval-index.js'

export type StateBackend = 'file' | 'redis'

export interface StateKVOptions {
  backend?: StateBackend
}

type UpdateOp = { type: string; path: string; value?: unknown }

const LOCAL_UPDATE_OPS = new Set(['set', 'remove', 'merge'])
const UNSAFE_PATHS = new Set(['__proto__', 'constructor', 'prototype'])
const ORDER_FIELDS = ['createdAt', 'timestamp', 'startedAt', 'updatedAt'] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function canApplyLocally(ops: UpdateOp[]): boolean {
  return ops.every(
    (op) =>
      LOCAL_UPDATE_OPS.has(op.type) &&
      typeof (op.path ?? '') === 'string' &&
      !UNSAFE_PATHS.has(op.path ?? '') &&
      (op.type !== 'merge' || isPlainObject(op.value)),
  )
}

export function applyUpdateOps(oldValue: unknown, ops: UpdateOp[]): unknown {
  let current: unknown =
    oldValue === null || oldValue === undefined ? {} : structuredClone(oldValue)
  for (const op of ops) {
    const path = op.path ?? ''
    if (op.type === 'set') {
      if (path === '') current = op.value ?? null
      else if (isPlainObject(current)) current[path] = op.value ?? null
    } else if (op.type === 'remove') {
      if (path === '') current = null
      else if (isPlainObject(current)) delete current[path]
    } else if (op.type === 'merge' && isPlainObject(op.value)) {
      if (path === '') {
        if (isPlainObject(current)) Object.assign(current, op.value)
      } else {
        const root: Record<string, unknown> = isPlainObject(current) ? current : {}
        const existing = root[path]
        const target = isPlainObject(existing) ? existing : {}
        Object.assign(target, op.value)
        root[path] = target
        current = root
      }
    }
  }
  return current
}

const MIN_ID_TIME = Date.UTC(2020, 0, 1)
const MAX_ID_TIME = Date.UTC(2100, 0, 1)

export function generatedIdTime(id: unknown): number | null {
  if (typeof id !== 'string') return null
  const parts = id.split('_')
  if (parts.length < 3) return null
  const segment = parts[parts.length - 2]!
  if (!/^[0-9a-z]{6,10}$/.test(segment)) return null
  const ms = parseInt(segment, 36)
  return ms >= MIN_ID_TIME && ms < MAX_ID_TIME ? ms : null
}

function orderKey(value: unknown): number {
  if (!isPlainObject(value)) return Number.POSITIVE_INFINITY
  const fromId = generatedIdTime(value.id)
  if (fromId !== null) return fromId
  for (const field of ORDER_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      if (!Number.isNaN(parsed)) return parsed
    }
  }
  return Number.POSITIVE_INFINITY
}

function idKey(value: unknown): string {
  if (!isPlainObject(value)) return ''
  const id = value.id ?? value.key
  return typeof id === 'string' ? id : typeof id === 'number' ? String(id) : ''
}

export function insertionOrderKey(value: unknown): { at: number; id: string } {
  return { at: orderKey(value), id: idKey(value) }
}

export function compareInsertionOrder(
  a: ReturnType<typeof insertionOrderKey>,
  b: ReturnType<typeof insertionOrderKey>,
): number {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

export function orderLikeInsertion<T>(values: T[]): T[] {
  return values
    .map((value) => ({ value, ...insertionOrderKey(value) }))
    .sort(compareInsertionOrder)
    .map((entry) => entry.value)
}

type Row = Record<string, any>
const OBS = 'mem:obs:'
const SESSIONS = 'mem:sessions'
const referenceScopes = new Set<string>([...OBSERVATION_REFERENCE_ROW_SCOPES, KV.graphSnapshot, KV.graphQueryDocuments, KV.graphQueryAdjacency])

function protectsSourceReferences(scope: string): boolean {
  const generation = scope.indexOf(':generation:')
  const logical = generation >= 0 && scope.startsWith('mem:graph:') ? scope.slice(0, generation) : scope
  return referenceScopes.has(logical) || scope.startsWith(OBS) || scope.startsWith('mem:enriched:')
}

export function isDeletedObservation(row: unknown): boolean {
  return !!row && typeof row === 'object' && (row as Row).emptyDeletion?.state === 'deleted'
}

export interface StatePage<T> {
  entries: Array<{ key: string; value: T }>
  total: number
  next_offset: number | null
}

export async function collectAll<T = unknown>(kv: StateKV, scope: string, signal?: AbortSignal): Promise<T[]> {
  signal?.throwIfAborted()
  if (typeof kv.iterate !== 'function') return kv.list<T>(scope)
  const out: T[] = []
  for await (const page of kv.iterate<T>(scope)) {
    signal?.throwIfAborted()
    out.push(...page)
  }
  if (kv.backend === 'redis') return orderLikeInsertion(out)
  return out
}

type CursorPageOptions = { limit: number; cursor?: string; order?: 'desc' | 'asc' }
type CursorPage<T> = { items: T[]; nextCursor?: string; total: number }

export class StateKV {
  private recoveryRows = new Map<string, Row>()
  private recoveryReady?: Promise<void>
  private recoveryUncertain = false
  private graphPlanReady?: Promise<void>
  private graphPlanPending = false
  private mutationQueue: Promise<void> = Promise.resolve()
  private writesClosing = false
  readonly backend: StateBackend
  constructor(private sdk: IIIClient, private options: StateKVOptions & { requireDurability?: boolean } = {}) {
    this.backend = options.backend ?? 'file'
  }

  async flush(): Promise<void> {
    if (!this.options.requireDurability) return
    try {
      const result = await this.sdk.trigger<Record<string, never>, { durability: string; flushedScopes: number }>({ function_id: 'state::flush', payload: {} })
      if (result?.durability !== 'file-flush-v1' || !Number.isSafeInteger(result.flushedScopes) || result.flushedScopes < 0) {
        throw new Error('StateModule did not confirm a supported durability flush')
      }
    } catch (error) {
      this.recoveryUncertain = true
      throw error
    }
  }

  requiresWriteRecovery(): boolean {
    return this.recoveryUncertain || (this.graphPlanPending && !hasActiveGraphWritePlan(this))
  }

  markWriteRecoveryRequired(): void {
    this.recoveryUncertain = true
  }

  private async guardGraphAccess(scope: string, key?: string, mutation = false): Promise<void> {
    this.graphPlanReady ??= (async () => {
      const pending = await this.get(KV.graphWritePlan, 'current')
      if (pending) { validateGraphWriteIntent(pending); this.graphPlanPending = true }
    })().catch(error => { this.recoveryUncertain = true; throw error })
    await this.graphPlanReady
    if (scope === KV.graphWritePlan && mutation && !permitsGraphPlanAccess(this, scope, key, true)) {
      throw new Error('Graph write intent requires the official recovery lifecycle')
    }
    if (this.graphPlanPending && !permitsGraphPlanAccess(this, scope, key, mutation)) {
      await waitForGraphWritePlan(this)
      if (this.graphPlanPending) throw new Error('Graph write recovery is pending; canonical writes and graph reads remain unavailable')
    }
  }

  private async *managedPages<T>(physicalScope: string, includeDeleted = false): AsyncGenerator<T[]> {
    const seen = new Set<string>()
    let total: number | undefined
    let offset = 0
    for (;;) {
      const page = await this.readNativePage<T>(physicalScope, offset, { includeDeleted: true })
      if (total !== undefined && page.total !== total) throw new Error('State scope changed during page traversal')
      total = page.total
      const rows: T[] = []
      for (const { key, value } of page.entries) {
        if (seen.has(key)) throw new Error('Duplicate native key during state page traversal')
        seen.add(key)
        if (physicalScope.startsWith(OBS) && value && typeof value === 'object' && 'emptyDeletion' in value) {
          const row = value as Row
          if (row.id !== key || physicalScope !== OBS + row.sessionId)
            throw new Error('Observation recovery identity differs from its native key or scope')
        }
        if (includeDeleted || !physicalScope.startsWith(OBS) || !isDeletedObservation(value)) rows.push(value)
      }
      if (rows.length) yield rows
      if (page.next_offset === null) break
      offset = page.next_offset
    }
  }

  private async *recoveryScopeRows(scope: string): AsyncGenerator<Row> {
    if (this.usesManagedState) {
      for await (const page of this.managedPages<Row>(scope, true)) yield* page
    } else {
      yield* await this.list<Row>(scope, { includeDeleted: true })
    }
  }

  async initializeObservationRecovery(): Promise<void> {
    this.recoveryReady ??= (async () => {
      const groups = (await this.listGroups()).filter(scope => scope.startsWith(OBS))
      let next = 0
      const rows = new Map<string, Row>()
      const scan = async () => {
        for (;;) {
          const scope = groups[next++]
          if (!scope) return
          for await (const row of this.recoveryScopeRows(scope)) {
            if (row.emptyDeletion === undefined) continue
            const state = row.emptyDeletion
            if (typeof row.id !== 'string' || scope !== OBS + row.sessionId ||
                !['deleted', 'restored'].includes(state?.state) || !Number.isSafeInteger(state.version) || state.version < 1) {
              throw new Error('Invalid observation recovery metadata; writes remain disabled')
            }
            if (rows.has(row.id)) throw new Error('Duplicate recovery observation ID')
            rows.set(row.id, row)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(8, groups.length) }, scan))
      this.recoveryRows = rows
    })()
    await this.recoveryReady
    if (this.recoveryUncertain) throw new Error('Observation recovery write outcome is uncertain; verify canonical state and restart the worker before writing')
  }

  hasObservationRecovery(sessionId?: string): boolean {
    return [...this.recoveryRows.values()].some(row => !sessionId || row.sessionId === sessionId)
  }

  assertRecoveryImportAllowed(value: unknown, replace = false): void {
    if (replace && this.recoveryRows.size) throw new Error('Replace import would erase recoverable observations')
    const protectedSessions = new Set([...this.recoveryRows.values()].map(row => row.sessionId))
    const protectedIds = new Set([...this.recoveryRows.keys(), ...protectedSessions])
    const memoryProvenanceArrays = new WeakMap<object, 'sessionIds' | 'sourceObservationIds'>()
    if (value && typeof value === 'object' && Array.isArray((value as Row).memories)) {
      for (const memory of (value as Row).memories) {
        if (!memory || typeof memory !== 'object') continue
        for (const field of ['sessionIds', 'sourceObservationIds'] as const) {
          if (Array.isArray(memory[field])) memoryProvenanceArrays.set(memory[field], field)
        }
      }
    }
    const visit = (item: unknown): void => {
      if (typeof item === 'string') {
        if (!protectedIds.has(item)) return
        const recoveredObservation = this.recoveryRows.get(item)
        throw new Error(isDeletedObservation(recoveredObservation)
          ? 'Cannot reference a deleted observation: ' + item
          : 'Import targets a protected observation or session; use the empty observation lifecycle')
      }
      if (Array.isArray(item)) {
        const provenanceField = memoryProvenanceArrays.get(item)
        for (const child of item) {
          if (typeof child !== 'string' || !protectedIds.has(child)) {
            visit(child)
            continue
          }
          const recoveredObservation = this.recoveryRows.get(child)
          if (provenanceField === 'sessionIds' && protectedSessions.has(child)) continue
          if (provenanceField === 'sourceObservationIds' && recoveredObservation && !isDeletedObservation(recoveredObservation)) continue
          throw new Error(isDeletedObservation(recoveredObservation)
            ? 'Cannot reference a deleted observation: ' + child
            : 'Import targets a protected observation or session; use the empty observation lifecycle')
        }
        return
      }
      if (item && typeof item === 'object') {
        for (const [key, child] of Object.entries(item)) {
          if (key === 'emptyDeletion' || protectedIds.has(key)) throw new Error('Import cannot install or overwrite observation recovery metadata')
          visit(child)
        }
      }
    }
    visit(value)
  }

  private assertSources(value: unknown): void {
    const visit = (item: unknown): void => {
      if (typeof item === 'string' && isDeletedObservation(this.recoveryRows.get(item))) {
        throw new Error('Cannot reference a deleted observation: ' + item)
      }
      if (item && typeof item === 'object') for (const child of Object.values(item)) visit(child)
    }
    if (this.recoveryRows.size) visit(value)
  }

  private async guardSet(scope: string, key: string, value: unknown): Promise<unknown> {
    await this.initializeObservationRecovery()
    await this.guardGraphAccess(scope, key, true)
    if (scope.startsWith(OBS)) {
      if (this.recoveryRows.has(key) || (value as Row)?.emptyDeletion !== undefined) {
        throw new Error('Protected observation requires the empty observation lifecycle')
      }
    }
    if (protectsSourceReferences(scope)) this.assertSources(value)
    if (scope === SESSIONS && this.hasObservationRecovery(key)) {
      const current = await this.get<Row>(scope, key)
      const row = value as Row
      if (!row || row.id !== key || row.project !== current?.project || (row.semanticGraphBootstrapSkipped ?? 0) !== 0 || row.semanticGraphBackfillThroughObservationId) {
        throw new Error('Cannot replace a protected session identity or bootstrap cursor')
      }
      const anchor = await this.get<Row>(OBS + key, row.semanticGraphThroughObservationId)
      const protectedRows = [...this.recoveryRows.values()].filter(obs => obs.sessionId === key)
      if (!anchor || anchor.sessionId !== key || protectedRows.some(obs => anchor.timestamp.localeCompare(obs.timestamp) < 0 || (anchor.timestamp === obs.timestamp && anchor.id.localeCompare(obs.id) <= 0))) {
        throw new Error('Cannot move a protected session cursor before a recoverable observation')
      }
      return { ...row, observationCount: (await this.list(OBS + key)).length }
    }
    return value
  }

  private async readScope(scope: string, key?: string): Promise<string> {
    if (scope.startsWith('mem:graph:') && scope !== KV.graphWritePlan) await this.guardGraphAccess(scope, key)
    const physical = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, physical)
    return physical
  }

  async get<T = unknown>(scope: string, key: string, options?: { includeDeleted?: boolean }): Promise<T | null> {
    scope = await this.readScope(scope, key)
    const row = await this.sdk.trigger<{ scope: string; key: string }, T | null>({ function_id: 'state::get', payload: { scope, key } })
    return scope.startsWith(OBS) && !options?.includeDeleted && isDeletedObservation(row) ? null : row ?? null
  }

  async closeWrites(): Promise<void> {
    this.writesClosing = true
    await this.mutationQueue
    const failures: unknown[] = []
    if (this.requiresWriteRecovery()) failures.push(new Error('Canonical write recovery is required; shutdown durability is unconfirmed'))
    try { await this.flush() } catch (error) { failures.push(error) }
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Canonical shutdown drain failed')
  }

  private persist<T>(functionId: string, payload: { scope: string; [key: string]: unknown }): Promise<T> {
    if (this.writesClosing) return Promise.reject(new Error("Canonical writes are closed for shutdown"))
    const run = () => this.persistNow<T>(functionId, payload)
    if (!this.options.requireDurability) return run()
    // Large concurrent writes can stall the managed loopback WebSocket.
    // Keep its mutation and required disk confirmation in one ordered unit.
    const pending = this.mutationQueue.then(run)
    this.mutationQueue = pending.then(() => {}, () => {})
    return pending
  }

  private async persistNow<T>(functionId: string, payload: { scope: string; [key: string]: unknown }): Promise<T> {
    // A queued write may have passed its guards before an earlier write failed.
    if (this.options.requireDurability && this.recoveryUncertain) {
      throw new Error('Observation recovery write outcome is uncertain; verify canonical state and restart the worker before writing')
    }
    try {
      if (payload.scope === KV.graphWritePlan && payload.key === 'current' && functionId === 'state::delete') await this.flush()
      const result = await this.sdk.trigger<any, T>({ function_id: functionId, payload })
      if (payload.scope === KV.graphWritePlan && payload.key === 'current' || !permitsGraphPlanAccess(this, payload.scope, payload.key as string, true)) await this.flush()
      return result
    } catch (error) {
      const replayable = !this.usesManagedState && !this.graphPlanPending && !inObservationRecovery() &&
        this.recoveryRows.size === 0 && canReconcileGraphWrite(payload.scope, payload.key)
      if (!replayable && (payload.scope === KV.archiveStates || payload.scope === SESSIONS ||
          protectsSourceReferences(payload.scope) || payload.scope.startsWith('mem:graph:'))) {
        this.recoveryUncertain = true
      }
      throw error
    }
  }

  private async withGraphMutation<T>(
    scope: string,
    key: string,
    operation: (resolvedScope: string) => Promise<T>,
    knownValue?: { value: unknown },
  ): Promise<T> {
    scope = await resolveGraphScope(this, scope)
    await ensureGraphConsistency(this, scope)
    const write = async () => {
      noteGraphSnapshotWrite(this, scope, key)
      try {
        return await operation(scope)
      } finally {
        noteGraphSnapshotWrite(this, scope, key)
      }
    }
    const orderedWrite = () => this.backend === 'redis'
      ? withKeyedLock(`state-update:${scope}\u0000${key}`, write)
      : write()
    const result = await withGraphIndexMutation(this, scope, key, () =>
      knownValue
        ? withGraphSnapshotIndexBarrier(this, scope, key, knownValue.value, orderedWrite)
        : withGraphSnapshotUnknownMutation(this, scope, key, orderedWrite),
    )
    await notifyGraphGenerationChange(this, scope, key)
    return result
  }

  async set<T = unknown>(scope: string, key: string, value: T): Promise<T> {
    return withObservationWrite(async () => {
      const guarded = await this.guardSet(scope, key, value)
      if (scope === KV.graphWritePlan && key === 'current') {
        validateGraphWriteIntent(guarded)
        this.graphPlanPending = true
      }
      return this.withGraphMutation(scope, key, physical =>
        this.persist<T>('state::set', { scope: physical, key, value: guarded }), { value: guarded })
    })
  }

  async update<T = unknown>(scope: string, key: string, ops: UpdateOp[]): Promise<T> {
    return withObservationWrite(async () => {
      await this.initializeObservationRecovery()
      await this.guardGraphAccess(scope, key, true)
      if (scope === KV.graphWritePlan) throw new Error('Graph write intent cannot be patched')
      if (scope.startsWith(OBS) && this.recoveryRows.has(key)) throw new Error('Protected observation cannot be updated')
      if (scope === SESSIONS && this.hasObservationRecovery(key)) {
        if (ops.some(op => op.type !== 'set' || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(op.path))) throw new Error('Protected session supports only top-level set updates')
        const updated = { ...await this.get<Row>(scope, key) }
        for (const op of ops) updated[op.path] = op.value
        const guarded = await this.guardSet(scope, key, updated) as Row
        ops = [...ops.filter(op => op.path !== 'observationCount'),
          { type: 'set', path: 'observationCount', value: guarded.observationCount }]
      }
      if (protectsSourceReferences(scope)) {
        this.assertSources(ops)
        if (ops.some(op => op.path.includes('emptyDeletion'))) throw new Error('Recovery metadata requires the empty observation lifecycle')
      }
      return this.withGraphMutation(scope, key, async physical => {
        if (this.backend === 'redis' && canApplyLocally(ops)) {
          const old_value = await this.sdk.trigger<{scope: string; key: string}, unknown>({
            function_id: 'state::get', payload: { scope: physical, key },
          })
          const new_value = await this.guardSet(scope, key, applyUpdateOps(old_value, ops))
          await this.persist('state::set', { scope: physical, key, value: new_value })
          return { old_value, new_value, errors: [] } as T
        }
        return this.persist<T>('state::update', { scope: physical, key, ops })
      })
    })
  }

  async delete(scope: string, key: string): Promise<void> {
    await withObservationWrite(async () => {
      await this.initializeObservationRecovery()
      await this.guardGraphAccess(scope, key, true)
      if ((scope === SESSIONS && this.hasObservationRecovery(key)) || (scope.startsWith(OBS) && this.hasObservationRecovery(scope.slice(OBS.length)))) {
        throw new Error('Protected session or observation cannot be permanently deleted')
      }
      await this.withGraphMutation(scope,key, physical => this.persist<void>('state::delete', { scope: physical, key }))
      if (scope === KV.graphWritePlan && key === 'current') this.graphPlanPending = false
    })
  }

  async writeEmptyObservation(row: Row): Promise<void> {
    if (!inObservationRecovery()) throw new Error('Exclusive observation recovery is required')
    await this.initializeObservationRecovery()
    await this.guardGraphAccess(OBS + row.sessionId, row.id, true)
    try {
      await this.persist('state::set', { scope: OBS + row.sessionId, key: row.id, value: row })
      this.recoveryRows.set(row.id, row)
    } catch (error) {
      this.recoveryUncertain = true
      throw error
    }
  }

  // Managed releases pin an engine with both durable flush and bounded reads.
  get usesManagedState(): boolean { return this.options.requireDurability === true }

  async listPage<T = unknown>(scope: string, offset?: number, options?: {includeDeleted?: boolean}): Promise<StatePage<T>>
  async listPage<T = unknown>(scope: string, opts: CursorPageOptions): Promise<CursorPage<T>>
  async listPage<T = unknown>(scope: string, arg: number | CursorPageOptions = 0, options?: {includeDeleted?: boolean}): Promise<StatePage<T> | CursorPage<T>> {
    return typeof arg === 'number' ? this.readNativePage<T>(await this.readScope(scope), arg, options) : this.readCursorPage<T>(scope, arg)
  }

  private async readNativePage<T>(scope: string, offset: number, options?: {includeDeleted?: boolean}): Promise<StatePage<T>> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid state page offset')
    const page = await this.sdk.trigger<{ scope: string; offset: number; limit: number }, StatePage<T>>({
      function_id: 'state::list_page', payload: { scope, offset, limit: 128 },
    })
    const entries = page?.entries
    if (!page || !Array.isArray(entries) || entries.length > 128 || !Number.isSafeInteger(page.total) || page.total < offset ||
        offset + entries.length > page.total || entries.some(entry => !entry || typeof entry.key !== 'string' || !Object.hasOwn(entry, 'value')) ||
        new Set(entries.map(entry => entry.key)).size !== entries.length ||
        (page.next_offset === null ? offset + entries.length !== page.total :
          entries.length === 0 || page.next_offset !== offset + entries.length || page.next_offset >= page.total)) {
      throw new Error('Invalid state::list_page response')
    }
    if (Buffer.byteLength(JSON.stringify(page), 'utf8') > 1_048_576) throw new Error('StateModule page exceeds its byte limit')
    if (scope.startsWith(OBS) && !options?.includeDeleted) return { ...page, entries: entries.filter(entry => !isDeletedObservation(entry.value)) }
    return page
  }

  async listGroups(): Promise<string[]> {
    const response = await this.sdk.trigger<Record<string, never>, { groups: string[] }>({ function_id: 'state::list_groups', payload: {} })
    if (!response || !Array.isArray(response.groups) || response.groups.some(scope => typeof scope !== 'string' || !scope.trim())) throw new Error('Invalid state::list_groups response')
    return [...new Set(response.groups)]
  }

  async list<T = unknown>(scope: string, options?: { includeDeleted?: boolean }): Promise<T[]> {
    scope = await this.readScope(scope)
    if (this.usesManagedState && this.backend === 'file') {
      const rows: T[] = []
      for await (const page of this.managedPages<T>(scope, options?.includeDeleted)) rows.push(...page)
      return rows
    }
    const rows = await this.sdk.trigger<{ scope: string }, T[]>({ function_id: 'state::list', payload: { scope } })
    const visible = scope.startsWith(OBS) && !options?.includeDeleted ? rows.filter(row => !isDeletedObservation(row)) : rows
    return this.backend === 'redis' ? orderLikeInsertion(visible) : visible
  }

  async listKeys(scope: string): Promise<string[]> {
    scope = await this.readScope(scope)
    return this.rawListKeys(scope)
  }

  async count(scope: string): Promise<number> {
    try {
      return (await this.listKeys(scope)).length
    } catch {
      return (await this.list(scope)).length
    }
  }

  private async rawListKeys(scope: string): Promise<string[]> {
    const result = await this.sdk.trigger<{ scope: string }, unknown>({
      function_id: 'state::list_keys',
      payload: { scope },
    })
    const keys = Array.isArray(result) ? result : (result as { keys?: unknown })?.keys
    if (!Array.isArray(keys) || !keys.every(key => typeof key === 'string') || new Set(keys).size !== keys.length)
      throw new Error('Invalid state::list_keys response')
    if (!scope.startsWith(OBS)) return keys
    await this.initializeObservationRecovery()
    return keys.filter(key => !isDeletedObservation(this.recoveryRows.get(key)))
  }

  async getMany<T = unknown>(
    scope: string,
    keys: string[],
    opts: { concurrency?: number } = {},
  ): Promise<Array<T | null>> {
    scope = await this.readScope(scope)
    const concurrency = Math.min(64, Math.max(1, Math.floor(opts.concurrency ?? 16)))
    return this.rawGetMany<T>(scope, keys, concurrency)
  }

  private async rawGetMany<T = unknown>(
    scope: string,
    keys: string[],
    concurrency: number,
  ): Promise<Array<T | null>> {
    const out: Array<T | null> = new Array(keys.length).fill(null)
    for (let start = 0; start < keys.length; start += concurrency) {
      const slice = keys.slice(start, start + concurrency)
      const values = await Promise.all(
        slice.map((key) =>
          this.sdk.trigger<{ scope: string; key: string }, T | null>({
            function_id: 'state::get',
            payload: { scope, key },
          }),
        ),
      )
      for (let i = 0; i < slice.length; i++) {
        const row = values[i]
        out[start + i] = scope.startsWith(OBS) && isDeletedObservation(row) ? null : row ?? null
      }
    }
    return out
  }

  async *iterate<T = unknown>(
    scope: string,
    opts: { pageSize?: number } = {},
  ): AsyncGenerator<T[]> {
    const pageSize = Math.min(1000, Math.max(1, Math.floor(opts.pageSize ?? 200)))
    scope = await this.readScope(scope)
    if (this.usesManagedState && this.backend === 'file') {
      for await (const rows of this.managedPages<T>(scope)) {
        for (let index = 0; index < rows.length; index += pageSize) yield rows.slice(index, index + pageSize)
      }
      return
    }
    const keys = await this.rawListKeys(scope)
    for (let start = 0; start < keys.length; start += pageSize) {
      const values = await this.rawGetMany<T>(scope, keys.slice(start, start + pageSize), 16)
      let page = values.filter((value): value is T => value !== null && value !== undefined)
      if (this.backend === 'redis') page = orderLikeInsertion(page)
      if (page.length) yield page
    }
  }

  private async readCursorPage<T>(scope: string, opts: CursorPageOptions): Promise<CursorPage<T>> {
    const limit = Math.max(1, Math.floor(opts.limit))
    const direction = opts.order === 'asc' ? 1 : -1
    scope = await this.readScope(scope)
    const keys = await this.rawListKeys(scope)
    const ranked = keys.map((key) => ({ key, at: generatedIdTime(key) }))
    const rank = (entry: { key: string; at: number | null }) =>
      entry.at === null ? Number.NEGATIVE_INFINITY : entry.at
    const compare = (a: { key: string; at: number | null }, b: { key: string; at: number | null }) => {
      if (rank(a) !== rank(b)) return (rank(a) - rank(b)) * direction
      return (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) * direction
    }
    ranked.sort(compare)
    const position = decodeCursor(opts.cursor)
    let start = 0
    if (position?.key) {
      const at = generatedIdTime(position.key)
      start = ranked.findIndex((entry) => compare(entry, { key: position.key!, at }) > 0)
      if (start < 0) start = ranked.length
    }
    const pageKeys = ranked.slice(start, start + limit).map((entry) => entry.key)
    const values = await this.rawGetMany<T>(scope, pageKeys, 16)
    const items = values.filter((value): value is T => value !== null && value !== undefined)
    const hasMore = start + pageKeys.length < ranked.length
    return {
      items,
      total: ranked.length,
      ...(hasMore && pageKeys.length
        ? { nextCursor: encodeCursor({ key: pageKeys[pageKeys.length - 1]! }) }
        : {}),
    }
  }

}
