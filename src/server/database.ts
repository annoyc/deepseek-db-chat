import mysql from 'mysql2/promise'
import type { DatabaseConnection, FilterEnumOption, SqlResultInfo } from '@/lib/types'
import {
  buildColumnEnumOptions,
  isMysqlStringDataType,
  parseCommentValueMappings,
  parseMysqlEnumOrSet,
} from '@/lib/smart-filter'
import { isDemoConnectionId } from '@/lib/demo-connection'
import { MAX_POOL_SIZE, QUERY_TIMEOUT_MS, MAX_RESULT_ROWS } from '@/lib/constants'
import { prepareSqlForExecution } from '@/lib/sql-guard'
import type { SqlPermission } from '@/lib/sql-guard'
import { resolveSqlPermission } from './sql-policy'
import { subsetTables } from './schema-subsetting'
import { databaseConnectionOptions, databaseConnectionFingerprint, databaseConnectionError } from './database-connection'
import { probeDatabaseConnection } from './connection-probe'
import { isDemoDatabaseTarget, resolveManagedDatabaseConnection } from './demo-database'

export interface PoolPolicy {
  connectionLimit: number
  maxIdle: number
  idleTimeout: number
  queueLimit: number
}

function parsePoolLimit(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number(raw.trim())
  return Number.isInteger(n) && n >= 1 && n <= 20 ? n : undefined
}

/**
 * Tighten per-instance pool concurrency and idle connection lifetime in serverless
 * runtimes and for the shared demo database so traffic bursts do not exhaust MySQL slots.
 */
export function resolvePoolPolicy(connection: DatabaseConnection, env: NodeJS.ProcessEnv = process.env): PoolPolicy {
  const serverless = Boolean(env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME || env.AWS_EXECUTION_ENV || env.NETLIFY || env.CF_PAGES)
  const isDemo = connection.managed === 'demo' || isDemoConnectionId(connection.id) || isDemoDatabaseTarget(connection)

  if (isDemo && serverless) {
    return {
      connectionLimit: parsePoolLimit(env.DEMO_DB_POOL_LIMIT) ?? 1,
      maxIdle: 0,
      idleTimeout: 10_000,
      queueLimit: 16,
    }
  }
  if (isDemo) {
    return {
      connectionLimit: parsePoolLimit(env.DEMO_DB_POOL_LIMIT) ?? 2,
      maxIdle: 1,
      idleTimeout: 30_000,
      queueLimit: 32,
    }
  }
  if (serverless) {
    return {
      connectionLimit: parsePoolLimit(env.DB_POOL_LIMIT) ?? 2,
      maxIdle: 0,
      idleTimeout: 15_000,
      queueLimit: 16,
    }
  }
  return {
    connectionLimit: parsePoolLimit(env.DB_POOL_LIMIT) ?? MAX_POOL_SIZE,
    maxIdle: 2,
    idleTimeout: 60_000,
    queueLimit: 0,
  }
}

type SessionMode = 'readonly' | 'write'
type ServerTimeoutDialect = 'mysql' | 'mariadb' | 'unsupported'

const KILL_QUERY_TIMEOUT_MS = 2_000
const pools = new Map<string, mysql.Pool>()
const poolFingerprints = new Map<string, string>()
const poolConnections = new WeakMap<mysql.Pool, DatabaseConnection>()
const poolTimeoutDialects = new WeakMap<mysql.Pool, ServerTimeoutDialect>()
const connectionSessionStates = new WeakMap<object, { mode: SessionMode; timeoutMs: number }>()

function mysqlErrorMeta(error: unknown): { code: string; errno?: number } {
  const err = error as { code?: string; errno?: number } | null
  return { code: err?.code ?? '', errno: err?.errno }
}

function isUnknownSystemVariableError(error: unknown): boolean {
  const { code, errno } = mysqlErrorMeta(error)
  return code === 'ER_UNKNOWN_SYSTEM_VARIABLE' || errno === 1193
}

function isUnsupportedSessionTimeoutError(error: unknown): boolean {
  const { code, errno } = mysqlErrorMeta(error)
  return (
    isUnknownSystemVariableError(error)
    || code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR'
    || errno === 1227
    || code === 'ER_OPTION_PREVENTS_STATEMENT'
    || errno === 1290
  )
}

/**
 * Enforce server-side statement execution timeout on the MySQL session.
 * Falls back to MariaDB's max_statement_time, or to client timeout + KILL QUERY
 * when the database engine or proxy does not support session timeout variables.
 */
async function applyServerExecutionTimeout(
  pool: mysql.Pool,
  conn: mysql.PoolConnection,
  timeoutMs: number,
): Promise<void> {
  const dialect = poolTimeoutDialects.get(pool) ?? 'mysql'
  if (dialect === 'unsupported') return

  const safeMs = Math.max(1, Math.trunc(timeoutMs))
  const safeSeconds = Number((safeMs / 1000).toFixed(3))

  if (dialect === 'mariadb') {
    try {
      await conn.query({ sql: `SET SESSION max_statement_time = ${safeSeconds}`, timeout: safeMs })
      return
    } catch (error) {
      if (isUnsupportedSessionTimeoutError(error)) {
        poolTimeoutDialects.set(pool, 'unsupported')
        console.warn('[database] Session query timeout variable unsupported; relying on client timeout + KILL QUERY')
        return
      }
      throw error
    }
  }

  try {
    await conn.query({ sql: `SET SESSION max_execution_time = ${safeMs}`, timeout: safeMs })
    poolTimeoutDialects.set(pool, 'mysql')
  } catch (error) {
    if (isUnknownSystemVariableError(error)) {
      try {
        await conn.query({ sql: `SET SESSION max_statement_time = ${safeSeconds}`, timeout: safeMs })
        poolTimeoutDialects.set(pool, 'mariadb')
        return
      } catch (mariaError) {
        if (isUnsupportedSessionTimeoutError(mariaError)) {
          poolTimeoutDialects.set(pool, 'unsupported')
          console.warn('[database] Session query timeout variable unsupported; relying on client timeout + KILL QUERY')
          return
        }
        throw mariaError
      }
    }
    if (isUnsupportedSessionTimeoutError(error)) {
      poolTimeoutDialects.set(pool, 'unsupported')
      console.warn('[database] Session query timeout variable unsupported; relying on client timeout + KILL QUERY')
      return
    }
    throw error
  }
}

/**
 * Apply database-layer session guardrails (transaction access mode + server-side
 * execution timeout) before running queries on a checked-out pool connection.
 */
async function configureSessionGuard(
  pool: mysql.Pool,
  conn: mysql.PoolConnection,
  mode: SessionMode,
  options: { timeoutMs?: number; force?: boolean } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? QUERY_TIMEOUT_MS
  const existing = connectionSessionStates.get(conn)
  if (!options.force && existing && existing.mode === mode && existing.timeoutMs === timeoutMs) {
    return
  }

  connectionSessionStates.delete(conn)
  const txSql = mode === 'write'
    ? 'SET SESSION TRANSACTION READ WRITE'
    : 'SET SESSION TRANSACTION READ ONLY'
  await conn.query({ sql: txSql, timeout: timeoutMs })
  await applyServerExecutionTimeout(pool, conn, timeoutMs)
  connectionSessionStates.set(conn, { mode, timeoutMs })
}

/**
 * Best-effort server-side cancellation via a short-lived dedicated connection so
 * single-connection pools (e.g. serverless demo DB) cannot deadlock on KILL QUERY.
 */
async function killServerQuery(connection: DatabaseConnection | undefined, threadId: unknown): Promise<void> {
  if (!connection) return
  if (typeof threadId !== 'number' || !Number.isSafeInteger(threadId) || threadId <= 0) return

  let killer: mysql.Connection | undefined
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  const closeKiller = (connToClose?: mysql.Connection) => {
    if (!connToClose) return
    try {
      if (typeof connToClose.destroy === 'function') connToClose.destroy()
      else void connToClose.end?.().catch(() => {})
    } catch {
      // ignore socket cleanup errors
    }
  }

  try {
    const options = {
      ...databaseConnectionOptions(connection),
      connectTimeout: KILL_QUERY_TIMEOUT_MS,
    }
    const connectAndKill = async () => {
      const created = await mysql.createConnection(options)
      if (timedOut) {
        closeKiller(created)
        return
      }
      killer = created
      await created.query({ sql: `KILL QUERY ${threadId}`, timeout: KILL_QUERY_TIMEOUT_MS })
    }
    const deadline = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timedOut = true
        closeKiller(killer)
        reject(new Error('KILL QUERY timed out'))
      }, KILL_QUERY_TIMEOUT_MS)
      timeoutHandle.unref?.()
    })
    const killWork = connectAndKill()
    // Suppress late rejections if the deadline wins first.
    killWork.catch(() => {})
    await Promise.race([killWork, deadline])
  } catch (error) {
    const { code } = mysqlErrorMeta(error)
    if (code !== 'ER_NO_SUCH_THREAD') {
      console.warn('[database] Best-effort KILL QUERY failed:', { code: code || 'UNKNOWN' })
    }
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
    closeKiller(killer)
  }
}

/** Metadata/profiling queries get the same read-only session guard and deadline as user-confirmed SQL. */
async function queryWithTimeout(
  pool: mysql.Pool,
  sql: string,
  values?: unknown[],
  options?: { forceSessionGuard?: boolean },
) {
  const connection = await pool.getConnection()
  const threadId = connection.threadId
  let destroyed = false
  let queryInFlight = false
  const destroyConnection = () => {
    if (!destroyed) {
      destroyed = true
      connectionSessionStates.delete(connection)
      connection.destroy()
    }
  }
  try {
    await configureSessionGuard(pool, connection, 'readonly', {
      timeoutMs: QUERY_TIMEOUT_MS,
      force: options?.forceSessionGuard,
    })
    queryInFlight = true
    const result = await connection.query({ sql, timeout: QUERY_TIMEOUT_MS }, values)
    queryInFlight = false
    return result
  } catch (error) {
    connectionSessionStates.delete(connection)
    if (mysqlErrorMeta(error).code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
      destroyConnection()
      if (queryInFlight) {
        await killServerQuery(poolConnections.get(pool), threadId)
      }
    }
    throw error
  } finally {
    if (!destroyed) connection.release()
  }
}

// ── Dictionary table detection & caching ──

interface DictEntry {
  value: string
  label: string
}

/** Cached dict mappings: dictType → [{ value, label }] */
type DictCache = Map<string, DictEntry[]>

/** Per-connection dict cache (populated once on first getTableSchema call) */
const dictCaches = new Map<string, { cache: DictCache; tableInfo: DictTableInfo | null }>()

interface DictTableInfo {
  tableName: string
  typeColumn: string
  valueColumn: string
  labelColumn: string
}

/**
 * Common dictionary table naming patterns in Chinese enterprise systems.
 * Ordered by popularity — first match wins.
 */
const DICT_TABLE_CANDIDATES = [
  'sys_dict_data', 'sys_dict_item', 'sys_dict_detail',
  'dict_data', 'dict_item', 'dict_detail',
  'sys_dictionary_data', 'sys_dictionary_item',
  't_dict_data', 't_dict_item',
  'base_dict_data', 'base_dict_item',
  'sys_dict', 'dict', 'sys_dictionary', 't_dict', 'base_dict',
  'code_item', 'code_table', 'lookup_item', 'lookup',
]

/** Possible column names for each role in a dictionary table */
const DICT_TYPE_COLS = ['dict_type', 'type', 'dict_code', 'code', 'type_code', 'category', 'dict_key', 'group_code', 'parent_code']
const DICT_VALUE_COLS = ['dict_value', 'value', 'item_value', 'code_value', 'data_value', 'dict_sort', 'item_code']
const DICT_LABEL_COLS = ['dict_label', 'label', 'name', 'item_text', 'item_name', 'dict_name', 'code_name', 'data_label', 'display_name', 'title']

/**
 * Detect if the database has a dictionary/lookup table and identify its structure.
 * Returns null if no dictionary table is found.
 */
async function detectDictTable(pool: mysql.Pool, database: string, tableNames: string[]): Promise<DictTableInfo | null> {
  const lowerSet = new Map(tableNames.map(t => [t.toLowerCase(), t]))

  for (const candidate of DICT_TABLE_CANDIDATES) {
    const actualName = lowerSet.get(candidate)
    if (!actualName) continue

    // Get columns of this candidate table
    const [cols] = await queryWithTimeout(pool,
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
      [database, actualName],
    )
    const colNames = (cols as Record<string, unknown>[]).map(c => String(c.COLUMN_NAME).toLowerCase())

    // Try to match the three required roles
    const typeCol = DICT_TYPE_COLS.find(c => colNames.includes(c))
    const valueCol = DICT_VALUE_COLS.find(c => colNames.includes(c))
    const labelCol = DICT_LABEL_COLS.find(c => colNames.includes(c))

    if (typeCol && valueCol && labelCol) {
      return { tableName: actualName, typeColumn: typeCol, valueColumn: valueCol, labelColumn: labelCol }
    }
  }
  return null
}

/**
 * Load all dictionary entries into a cache, grouped by dict_type.
 */
async function loadDictCache(pool: mysql.Pool, info: DictTableInfo): Promise<DictCache> {
  const cache: DictCache = new Map()
  try {
    const [rows] = await queryWithTimeout(pool,
      `SELECT \`${info.typeColumn}\` AS dict_type, \`${info.valueColumn}\` AS dict_value, \`${info.labelColumn}\` AS dict_label
       FROM \`${info.tableName}\`
       WHERE \`${info.typeColumn}\` IS NOT NULL AND \`${info.labelColumn}\` IS NOT NULL
       ORDER BY \`${info.typeColumn}\`, \`${info.valueColumn}\`
       LIMIT 2000`,
    )
    for (const row of rows as Record<string, unknown>[]) {
      const type = String(row.dict_type)
      const entry: DictEntry = { value: String(row.dict_value), label: String(row.dict_label) }
      if (!cache.has(type)) cache.set(type, [])
      cache.get(type)!.push(entry)
    }
  } catch (err) { console.warn('[database] Failed to load dict cache:', err) }
  return cache
}

/**
 * Get or initialize the dictionary cache for a connection.
 */
async function getOrInitDictCache(pool: mysql.Pool, connection: DatabaseConnection, tableNames: string[]): Promise<{ cache: DictCache; tableInfo: DictTableInfo | null }> {
  const key = connection.id
  if (dictCaches.has(key)) return dictCaches.get(key)!

  const tableInfo = await detectDictTable(pool, connection.database, tableNames)
  const cache = tableInfo ? await loadDictCache(pool, tableInfo) : new Map()
  const result = { cache, tableInfo }
  dictCaches.set(key, result)
  return result
}

/**
 * Try to find dictionary labels for a column by matching dict_type against:
 *   1. Exact column name (e.g., dict_type='status' for column 'status')
 *   2. table_column pattern (e.g., dict_type='order_status' for orders.status)
 *   3. Fuzzy prefix match (e.g., dict_type='user_type' for column 'type' in users table)
 */
function lookupDictEntries(cache: DictCache, tableName: string, columnName: string): DictEntry[] | null {
  const colLower = columnName.toLowerCase()
  const tableLower = tableName.toLowerCase().replace(/^(sys_|t_|tb_|tbl_)/, '')

  // Priority 1: exact match on column name
  const exact = cache.get(colLower)
  if (exact && exact.length > 0) return exact

  // Priority 2: table_column compound key
  const compound = cache.get(`${tableLower}_${colLower}`)
  if (compound && compound.length > 0) return compound

  // Priority 3: try without common column suffixes
  // e.g., 'order_status' column → try dict_type='order_status'
  const withoutSuffix = colLower.replace(/_(status|type|state|level|code|kind|mode|flag|category)$/, '')
  if (withoutSuffix !== colLower) {
    const suffixMatch = cache.get(colLower) ?? cache.get(`${tableLower}_${withoutSuffix}`)
    if (suffixMatch && suffixMatch.length > 0) return suffixMatch
  }

  // Priority 4: scan all dict_types for a key that ends with the column name
  for (const [dictType, entries] of cache) {
    if (dictType.endsWith(`_${colLower}`) || dictType.endsWith(`.${colLower}`)) {
      return entries
    }
  }

  return null
}

export function getPool(connection: DatabaseConnection): mysql.Pool {
  connection = resolveManagedDatabaseConnection(connection)
  const options = databaseConnectionOptions(connection)
  const policy = resolvePoolPolicy(connection)
  const fp = `${databaseConnectionFingerprint(connection, options)}:${policy.connectionLimit}:${policy.maxIdle}:${policy.idleTimeout}:${policy.queueLimit}`
  const existingPool = pools.get(connection.id)
  const existingFp = poolFingerprints.get(connection.id)

  if (existingPool && existingFp === fp) {
    return existingPool
  }

  if (existingPool) {
    existingPool.end().catch((err) => console.warn('[database] Failed to close stale pool:', err))
    pools.delete(connection.id)
    poolFingerprints.delete(connection.id)
    dictCaches.delete(connection.id)
  }

  const pool = mysql.createPool({
    ...options,
    ...policy,
    waitForConnections: true,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    supportBigNumbers: true,
    bigNumberStrings: true,
  })

  pools.set(connection.id, pool)
  poolFingerprints.set(connection.id, fp)
  poolConnections.set(pool, connection)
  return pool
}

export async function testConnection(connection: DatabaseConnection): Promise<{ success: boolean; error?: string }> {
  try {
    connection = resolveManagedDatabaseConnection(connection)
    await probeDatabaseConnection(databaseConnectionOptions(connection))
    return { success: true }
  } catch (err) {
    console.error('[database] Test connection failed:', { code: (err as { code?: string })?.code ?? 'UNKNOWN' })
    return { success: false, error: databaseConnectionError(err) }
  }
}

/**
 * Check whether a table name exists in the current database.
 * Used to prevent SQL injection via table name parameters.
 */
async function tableExists(connection: DatabaseConnection, tableName: string): Promise<boolean> {
  const pool = getPool(connection)
  const [rows] = await queryWithTimeout(pool,
    `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [connection.database, tableName],
  )
  return ((rows as Record<string, unknown>[])[0]?.cnt as number) > 0
}

export async function executeQuery(connection: DatabaseConnection, sql: string, requestedPermission: SqlPermission = 'readonly', signal?: AbortSignal): Promise<SqlResultInfo> {
  connection = resolveManagedDatabaseConnection(connection)
  signal?.throwIfAborted()
  // The final database boundary re-checks trusted server policy even when called outside the RPC.
  const prepared = prepareSqlForExecution(sql, resolveSqlPermission(connection, requestedPermission), MAX_RESULT_ROWS)
  const pool = getPool(connection)
  const sessionMode: SessionMode = prepared.isWrite ? 'write' : 'readonly'

  const conn = await pool.getConnection()
  const threadId = conn.threadId
  let destroyed = false
  let queryInFlight = false
  let sessionWriteMode = false
  let killPromise: Promise<void> | null = null
  let rejectAbort: (error: Error) => void = () => {}
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
  aborted.catch(() => {})
  const destroyConnection = () => {
    if (!destroyed) {
      destroyed = true
      connectionSessionStates.delete(conn)
      conn.destroy()
    }
  }
  const triggerServerKill = () => {
    if (!killPromise) {
      killPromise = killServerQuery(connection, threadId)
    }
    return killPromise
  }
  const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => {
    if (!signal) return promise
    promise.catch(() => {})
    return Promise.race([promise, aborted])
  }
  const onAbort = () => {
    destroyConnection()
    if (queryInFlight) {
      void triggerServerKill()
    }
    // mysql2 destroy() closes the socket but does not guarantee that an in-flight
    // query promise settles. Stop awaiting it independently of driver callbacks.
    rejectAbort(new Error('SQL request aborted'))
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (signal?.aborted) {
      destroyConnection()
      signal.throwIfAborted()
    }
    if (sessionMode === 'write') sessionWriteMode = true
    await raceWithAbort(configureSessionGuard(pool, conn, sessionMode, {
      timeoutMs: QUERY_TIMEOUT_MS,
      force: true,
    }))
    signal?.throwIfAborted()

    const start = Date.now()
    queryInFlight = true
    const [rows, fields] = await raceWithAbort(conn.query({
      sql: prepared.sql,
      timeout: QUERY_TIMEOUT_MS,
    }))
    signal?.throwIfAborted()
    queryInFlight = false

    const executionTime = Date.now() - start

    if (Array.isArray(rows)) {
      const columns = fields ? (fields as mysql.FieldPacket[]).map((f) => f.name) : []
      // BigInt-safe serialization: convert to String to preserve precision
      const truncated = rows.length > MAX_RESULT_ROWS
      const data = JSON.parse(JSON.stringify(rows.slice(0, MAX_RESULT_ROWS), (_key, value) =>
        typeof value === 'bigint' ? String(value) : value
      )) as Record<string, unknown>[]
      return {
        columns,
        rows: data,
        rowCount: data.length,
        executionTime,
        executedSql: prepared.sql,
        truncated,
        maxRows: MAX_RESULT_ROWS,
        resultLimitApplied: prepared.resultLimitApplied || truncated,
      }
    }

    const result = rows as mysql.ResultSetHeader
    return {
      columns: ['affectedRows', 'insertId', 'changedRows'],
      rows: [{ affectedRows: result.affectedRows, insertId: result.insertId, changedRows: result.changedRows }],
      rowCount: 1,
      executionTime,
      executedSql: prepared.sql,
      truncated: false,
      resultLimitApplied: false,
    }
  } catch (error) {
    connectionSessionStates.delete(conn)
    if (signal?.aborted) {
      if (queryInFlight) await triggerServerKill()
      const cancelled = new Error(prepared.isWrite
        ? 'SQL 请求已取消；写操作可能已经提交，断开连接不代表回滚，请核对数据库结果'
        : 'SQL 请求已取消，数据库连接已断开并尝试终止服务端查询')
      cancelled.name = 'AbortError'
      throw cancelled
    }
    if (mysqlErrorMeta(error).code === 'PROTOCOL_SEQUENCE_TIMEOUT') {
      destroyConnection()
      if (queryInFlight) await triggerServerKill()
    }
    throw error
  } finally {
    signal?.removeEventListener('abort', onAbort)
    // Never return a pooled connection in READ WRITE mode.
    if (!destroyed && sessionWriteMode) {
      try {
        await conn.query({ sql: 'SET SESSION TRANSACTION READ ONLY', timeout: QUERY_TIMEOUT_MS })
        connectionSessionStates.set(conn, { mode: 'readonly', timeoutMs: QUERY_TIMEOUT_MS })
      } catch {
        destroyConnection()
      }
    }
    if (!destroyed) conn.release()
  }
}

export type TableType = 'BASE TABLE' | 'VIEW'

export async function listTables(connection: DatabaseConnection, tableType?: TableType): Promise<string[]> {
  const pool = getPool(connection)
  if (tableType) {
    const [rows] = await queryWithTimeout(pool,
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = ?
       ORDER BY TABLE_NAME`,
      [connection.database, tableType],
    )
    return (rows as { TABLE_NAME: string }[]).map(row => row.TABLE_NAME)
  }
  const [rows] = await queryWithTimeout(pool, 'SHOW TABLES')
  return (rows as Record<string, string>[]).map((row) => Object.values(row)[0])
}

/**
 * Get foreign key relationships for a specific table.
 * Returns both outgoing FKs (this table references others) and incoming FKs (others reference this table).
 */
async function getForeignKeys(connection: DatabaseConnection, tableName: string): Promise<string> {
  const pool = getPool(connection)

  // Outgoing: columns in this table that reference other tables
  const [outgoing] = await queryWithTimeout(pool,
    `SELECT
       kcu.COLUMN_NAME,
       kcu.REFERENCED_TABLE_NAME,
       kcu.REFERENCED_COLUMN_NAME,
       kcu.CONSTRAINT_NAME
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
     WHERE kcu.TABLE_SCHEMA = ?
       AND kcu.TABLE_NAME = ?
       AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
     ORDER BY kcu.CONSTRAINT_NAME, kcu.ORDINAL_POSITION`,
    [connection.database, tableName],
  )

  // Incoming: columns in other tables that reference this table
  const [incoming] = await queryWithTimeout(pool,
    `SELECT
       kcu.TABLE_NAME AS source_table,
       kcu.COLUMN_NAME AS source_column,
       kcu.REFERENCED_COLUMN_NAME,
       kcu.CONSTRAINT_NAME
     FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
     WHERE kcu.TABLE_SCHEMA = ?
       AND kcu.REFERENCED_TABLE_NAME = ?
     ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME`,
    [connection.database, tableName],
  )

  let fk = ''

  if ((outgoing as unknown[]).length > 0) {
    fk += '\nForeign Keys (outgoing):\n'
    for (const row of outgoing as Record<string, unknown>[]) {
      fk += `  - ${row.COLUMN_NAME} → ${row.REFERENCED_TABLE_NAME}.${row.REFERENCED_COLUMN_NAME}\n`
    }
  }

  if ((incoming as unknown[]).length > 0) {
    fk += '\nReferenced By (incoming):\n'
    for (const row of incoming as Record<string, unknown>[]) {
      fk += `  - ${row.source_table}.${row.source_column} → ${tableName}.${row.REFERENCED_COLUMN_NAME}\n`
    }
  }

  return fk
}

/**
 * Extract value-to-meaning mappings from column comments.
 * Common patterns in Chinese dev teams:
 *   "状态：0=正常,1=禁用,2=注销"
 *   "类型(1:普通 2:VIP 3:企业)"
 *   "0-未审核 1-已审核 2-已拒绝"
 */
function extractValueMappings(comment: string): string | null {
  const map = parseCommentValueMappings(comment)
  if (map.size < 2) return null
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join(', ')
}

/**
 * Extract ENUM/SET option values from COLUMN_TYPE string.
 * e.g. "enum('active','inactive','pending')" → ['active','inactive','pending']
 */
function parseEnumOptions(columnType: string): string[] | null {
  return parseMysqlEnumOrSet(columnType)?.values ?? null
}

export async function getTableSchema(connection: DatabaseConnection, tableName: string, dictCacheOverride?: DictCache): Promise<string> {
  if (!(await tableExists(connection, tableName))) {
    throw new Error(`表 "${tableName}" 不存在于数据库 "${connection.database}" 中`)
  }

  const pool = getPool(connection)

  // Initialize or retrieve dictionary cache for this connection
  let dictCache: DictCache = dictCacheOverride ?? new Map()
  if (!dictCacheOverride) {
    try {
      const tables = await listTables(connection)
      const { cache } = await getOrInitDictCache(pool, connection, tables)
      dictCache = cache
    } catch (err) { console.warn('[database] Dict cache init skipped:', err) }
  }

  const [columns] = await queryWithTimeout(pool,
    `SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, COLUMN_COMMENT, EXTRA
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [connection.database, tableName],
  )

  const [indexes] = await queryWithTimeout(pool, `SHOW INDEX FROM \`${tableName}\``)

  // Get table row count for context
  const [countResult] = await queryWithTimeout(pool,
    `SELECT TABLE_ROWS FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [connection.database, tableName],
  )
  const approxRows = (countResult as Record<string, unknown>[])[0]?.TABLE_ROWS

  let schema = `Table: ${tableName}`
  if (approxRows != null) schema += ` (~${approxRows} rows)`
  schema += '\n\nColumns:\n'

  // Collect columns that behave as enums for distribution queries:
  // 1. MySQL ENUM/SET types (parsed from COLUMN_TYPE)
  // 2. Integer/varchar "status code" columns (detected by naming + type heuristics)
  const enumLikeCols: { name: string; source: 'enum' | 'status_code' }[] = []
  const dateCols: string[] = []

  // Heuristic: column names that commonly encode status codes or categories
  const STATUS_NAME_PATTERNS = /^(status|state|type|level|role|grade|category|kind|mode|phase|flag|is_|has_|can_)/i
  const STATUS_CODE_TYPES = new Set(['tinyint', 'smallint', 'int', 'mediumint', 'bigint'])

  for (const col of columns as Record<string, unknown>[]) {
    const colName = String(col.COLUMN_NAME)
    const colType = String(col.COLUMN_TYPE)
    const dataType = String(col.DATA_TYPE).toLowerCase()
    const comment = col.COLUMN_COMMENT ? String(col.COLUMN_COMMENT) : ''
    const extra = col.EXTRA ? String(col.EXTRA) : ''
    const isPK = col.COLUMN_KEY === 'PRI'
    const isAutoInc = extra.includes('auto_increment')

    schema += `  - ${colName} ${colType}`
    if (isPK) schema += ' [PRIMARY KEY]'
    if (col.COLUMN_KEY === 'UNI') schema += ' [UNIQUE]'
    if (col.IS_NULLABLE === 'NO') schema += ' NOT NULL'
    if (col.COLUMN_DEFAULT !== null) schema += ` DEFAULT ${col.COLUMN_DEFAULT}`
    if (isAutoInc) schema += ' AUTO_INCREMENT'
    if (comment) schema += ` -- ${comment}`

    // 1. MySQL ENUM/SET: parse and display possible values
    const enumVals = parseEnumOptions(colType)
    if (enumVals && enumVals.length > 0) {
      schema += ` [可选值: ${enumVals.join(', ')}]`
      enumLikeCols.push({ name: colName, source: 'enum' })
    }

    // 2. Integer/varchar status code columns: detect by naming conventions
    // Skip primary keys, auto-increment, and foreign key-like columns (*_id)
    if (!enumVals && !isPK && !isAutoInc && !colName.toLowerCase().endsWith('_id')) {
      const isStatusType = STATUS_CODE_TYPES.has(dataType) || dataType === 'varchar'
      const hasStatusName = STATUS_NAME_PATTERNS.test(colName)
      const hasValueMapping = /\d\s*[=:：]\s*\S/.test(comment)

      // Also check if dictionary table has entries for this column
      const dictEntries = dictCache.size > 0 ? lookupDictEntries(dictCache, tableName, colName) : null
      const hasDictMatch = dictEntries && dictEntries.length > 0

      if (isStatusType && (hasStatusName || hasValueMapping || hasDictMatch)) {
        enumLikeCols.push({ name: colName, source: 'status_code' })

        if (hasDictMatch) {
          // Dictionary table is the most authoritative source
          const dictDisplay = dictEntries!.slice(0, 20).map(e => `${e.value}=${e.label}`).join(', ')
          schema += ` [字典值: ${dictDisplay}]`
        } else if (hasValueMapping) {
          const mappings = extractValueMappings(comment)
          if (mappings) {
            schema += ` [值含义: ${mappings}]`
          }
        }
      }
    }

    if (['date', 'datetime', 'timestamp'].includes(dataType)) {
      dateCols.push(colName)
    }

    schema += '\n'
  }

  if ((indexes as unknown[]).length > 0) {
    schema += '\nIndexes:\n'
    const indexMap = new Map<string, string[]>()
    for (const idx of indexes as Record<string, unknown>[]) {
      const name = idx.Key_name as string
      if (!indexMap.has(name)) indexMap.set(name, [])
      indexMap.get(name)!.push(idx.Column_name as string)
    }
    for (const [name, cols] of indexMap) {
      schema += `  - ${name}: (${cols.join(', ')})\n`
    }
  }

  const fkInfo = await getForeignKeys(connection, tableName)
  if (fkInfo) {
    schema += fkInfo
  }

  // Append date range hints for time-based columns
  if (dateCols.length > 0) {
    try {
      const dateHints: string[] = []
      for (const dc of dateCols.slice(0, 3)) {
        const [rangeRows] = await queryWithTimeout(pool,
          `SELECT MIN(\`${dc}\`) AS min_val, MAX(\`${dc}\`) AS max_val FROM \`${tableName}\` WHERE \`${dc}\` IS NOT NULL`,
        )
        const range = (rangeRows as Record<string, unknown>[])[0]
        if (range?.min_val && range?.max_val) {
          dateHints.push(`  - ${dc}: ${String(range.min_val).slice(0, 19)} ~ ${String(range.max_val).slice(0, 19)}`)
        }
      }
      if (dateHints.length > 0) {
        schema += '\nDate Ranges:\n' + dateHints.join('\n') + '\n'
      }
    } catch (err) { console.warn('[database] Date range query skipped:', err) }
  }

  // Append value distribution for all enum-like columns (ENUM + status code integers)
  if (enumLikeCols.length > 0) {
    try {
      const distHints: string[] = []
      for (const ec of enumLikeCols.slice(0, 8)) {
        // First check cardinality — skip high-cardinality columns (not truly enum-like)
        const [cardRows] = await queryWithTimeout(pool,
          `SELECT COUNT(DISTINCT \`${ec.name}\`) AS card FROM \`${tableName}\` WHERE \`${ec.name}\` IS NOT NULL`,
        )
        const cardinality = Number((cardRows as Record<string, unknown>[])[0]?.card ?? 0)
        if (cardinality > 30 || cardinality === 0) continue

        const [distRows] = await queryWithTimeout(pool,
          `SELECT \`${ec.name}\` AS val, COUNT(*) AS cnt FROM \`${tableName}\` WHERE \`${ec.name}\` IS NOT NULL GROUP BY \`${ec.name}\` ORDER BY cnt DESC LIMIT 15`,
        )
        const dist = (distRows as Record<string, unknown>[])
          .map(r => `${r.val}(${r.cnt})`)
          .join(', ')
        if (dist) {
          const label = ec.source === 'status_code' ? `${ec.name} (状态码)` : ec.name
          distHints.push(`  - ${label}: ${dist}`)
        }
      }
      if (distHints.length > 0) {
        schema += '\nValue Distribution:\n' + distHints.join('\n') + '\n'
      }
    } catch (err) { console.warn('[database] Value distribution query skipped:', err) }
  }

  return schema
}

/**
 * Get a comprehensive overview of the entire database.
 * Includes: table names, row counts, table comments, and all foreign key relationships.
 * This is designed to be called once at the beginning of a conversation to give the AI
 * a global understanding of the database structure.
 */
export async function getDatabaseOverview(connection: DatabaseConnection, userQuery?: string, seedTables?: string[]): Promise<string> {
  const pool = getPool(connection)

  // Parallel: fetch tables and FKs simultaneously
  const [tablesResult, fksResult] = await Promise.all([
    queryWithTimeout(pool,
      `SELECT TABLE_NAME, TABLE_ROWS, TABLE_COMMENT, AUTO_INCREMENT
       FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_SCHEMA = ?
         AND TABLE_TYPE = 'BASE TABLE'
       ORDER BY TABLE_NAME`,
      [connection.database],
    ),
    queryWithTimeout(pool,
      `SELECT
         kcu.TABLE_NAME,
         kcu.COLUMN_NAME,
         kcu.REFERENCED_TABLE_NAME,
         kcu.REFERENCED_COLUMN_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
       WHERE kcu.TABLE_SCHEMA = ?
         AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
       ORDER BY kcu.TABLE_NAME, kcu.CONSTRAINT_NAME`,
      [connection.database],
    ),
  ])

  const tables = tablesResult[0]
  const allFks = fksResult[0]

  if ((tables as unknown[]).length === 0) {
    return `数据库 "${connection.database}" 中没有基础表（BASE TABLE，不含视图）。`
  }

  const allTableMetas = (tables as Record<string, unknown>[]).map(t => ({
    name: t.TABLE_NAME as string,
    comment: (t.TABLE_COMMENT as string) ?? '',
    rowCount: t.TABLE_ROWS != null ? Number(t.TABLE_ROWS) : null,
  }))

  const fkEdges = (allFks as Record<string, unknown>[]).map(fk => ({
    from: fk.TABLE_NAME as string,
    to: fk.REFERENCED_TABLE_NAME as string,
  }))

  // Schema Subsetting: for large databases, only show relevant tables
  const { tables: visibleTables, hiddenCount, totalCount } = subsetTables(allTableMetas, userQuery ?? '', fkEdges, seedTables)

  let overview = `数据库: ${connection.database}\n`
  if (hiddenCount > 0) {
    overview += `共 ${totalCount} 张基础表（BASE TABLE，不含视图；基于问题相关性展示 ${visibleTables.length} 张，另有 ${hiddenCount} 张可通过 list_tables 查看完整列表）\n\n`
  } else {
    overview += `共 ${totalCount} 张基础表（BASE TABLE，不含视图）\n\n`
  }

  // Table summary (only visible subset)
  overview += '=== 表概览 ===\n'
  const tableNames: string[] = []
  for (const t of visibleTables) {
    tableNames.push(t.name)
    const rows = t.rowCount != null ? `~${t.rowCount} rows` : 'unknown rows'
    const comment = t.comment ? ` -- ${t.comment}` : ''
    overview += `  ${t.name} (${rows})${comment}\n`
  }

  // FK relationships (only those involving visible tables)
  const visibleSet = new Set(visibleTables.map(t => t.name.toLowerCase()))
  const relevantFks = (allFks as Record<string, unknown>[]).filter(fk => {
    const from = (fk.TABLE_NAME as string).toLowerCase()
    const to = (fk.REFERENCED_TABLE_NAME as string).toLowerCase()
    return visibleSet.has(from) || visibleSet.has(to)
  })

  if (relevantFks.length > 0) {
    overview += '\n=== 表关系（外键）===\n'
    for (const fk of relevantFks) {
      overview += `  ${fk.TABLE_NAME}.${fk.COLUMN_NAME} → ${fk.REFERENCED_TABLE_NAME}.${fk.REFERENCED_COLUMN_NAME}\n`
    }
  } else {
    overview += '\n=== 表关系 ===\n  无外键约束。\n'
  }

  // 3 & 4: Parallel — infer join paths + detect dictionary table
  const allTableNames = allTableMetas.map(t => t.name)
  const [inferred, dictResult] = await Promise.all([
    inferJoinPaths(allTableNames, pool, connection.database),
    getOrInitDictCache(pool, connection, allTableNames).catch(() => null),
  ])

  // Only show inferred joins involving visible tables
  const relevantInferred = inferred.filter(j =>
    visibleSet.has(j.fromTable.toLowerCase()) || visibleSet.has(j.toTable.toLowerCase()),
  )
  if (relevantInferred.length > 0) {
    overview += '\n=== 推断的关联关系（基于命名规则）===\n'
    overview += '  以下关联基于字段命名规则推断，生成 JOIN 时可优先参考：\n'
    for (const j of relevantInferred) {
      overview += `  ${j.fromTable}.${j.fromColumn} → ${j.toTable}.${j.toColumn} (${j.confidence})\n`
    }
  }

  // Dictionary table report
  if (dictResult?.tableInfo) {
    const { tableInfo } = dictResult
    overview += `\n=== 字典表 ===\n`
    overview += `  发现字典表: ${tableInfo.tableName}\n`
    overview += `  结构: ${tableInfo.typeColumn}(字典类型), ${tableInfo.valueColumn}(编码值), ${tableInfo.labelColumn}(显示名称)\n`
    overview += `  调用 get_table_schema 时，状态码字段会自动查询字典表获取值含义映射。\n`
  }

  overview += '\n【提示】以上是数据库的全局结构。如需编写 SQL，请对涉及的表调用 get_table_schema 获取详细字段信息。'
  if (hiddenCount > 0) {
    overview += `\n注意：由于表数量较多，以上仅展示与问题可能相关的 ${visibleTables.length} 张表。如果所需的表未在上方列出，请调用 list_tables 查看完整列表，再对具体表调用 get_table_schema。`
  }

  return overview
}

interface InferredJoin {
  fromTable: string
  fromColumn: string
  toTable: string
  toColumn: string
  confidence: 'high' | 'medium'
}

/**
 * Infer likely JOIN paths by matching column naming conventions:
 *   - table_name_id / tableNameId → table_name.id
 *   - xxx_id where "xxxs" or "xxx" is a table name → xxx.id
 */
async function inferJoinPaths(
  tableNames: string[],
  pool: mysql.Pool,
  database: string,
): Promise<InferredJoin[]> {
  const results: InferredJoin[] = []
  const tableSet = new Set(tableNames.map(t => t.toLowerCase()))

  // Build lookup: table name → possible singular/plural forms
  const tableVariants = new Map<string, string>()
  for (const t of tableNames) {
    const lower = t.toLowerCase()
    tableVariants.set(lower, t)
    if (lower.endsWith('s')) tableVariants.set(lower.slice(0, -1), t)
    if (lower.endsWith('es')) tableVariants.set(lower.slice(0, -2), t)
    if (lower.endsWith('ies')) tableVariants.set(lower.slice(0, -3) + 'y', t)
  }

  try {
    // Get all columns ending with _id across the database
    const [idCols] = await queryWithTimeout(pool,
      `SELECT TABLE_NAME, COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ?
         AND (COLUMN_NAME LIKE '%\\_id' OR COLUMN_NAME LIKE '%Id')
         AND COLUMN_KEY != 'PRI'
       ORDER BY TABLE_NAME, COLUMN_NAME`,
      [database],
    )

    const seen = new Set<string>()
    for (const row of idCols as Record<string, unknown>[]) {
      const fromTable = String(row.TABLE_NAME)
      const colName = String(row.COLUMN_NAME)

      // Extract the referenced entity name from the column name
      // e.g. "user_id" → "user", "order_item_id" → "order_item", "userId" → "user"
      let refName = ''
      if (colName.endsWith('_id')) {
        refName = colName.slice(0, -3)
      } else if (colName.endsWith('Id') && colName.length > 2) {
        // camelCase: userId → user, orderItemId → order_item
        refName = colName.slice(0, -2).replace(/([A-Z])/g, '_$1').toLowerCase().replace(/^_/, '')
      }
      if (!refName || refName === fromTable.toLowerCase()) continue

      // Try to match against known tables
      const targetTable = tableVariants.get(refName)
        ?? tableVariants.get(refName + 's')
        ?? tableVariants.get(refName + 'es')
      if (!targetTable) continue
      if (targetTable.toLowerCase() === fromTable.toLowerCase()) continue

      const key = `${fromTable}.${colName}->${targetTable}`
      if (seen.has(key)) continue
      seen.add(key)

      // Exact name match = high confidence, plural/variant = medium
      const confidence: 'high' | 'medium' = tableSet.has(refName) ? 'high' : 'medium'

      results.push({
        fromTable,
        fromColumn: colName,
        toTable: targetTable,
        toColumn: 'id',
        confidence,
      })
    }
  } catch (err) { console.warn('[database] Join path inference skipped:', err) }

  // Sort: high confidence first
  results.sort((a, b) => (a.confidence === 'high' ? 0 : 1) - (b.confidence === 'high' ? 0 : 1))
  return results.slice(0, 50)
}

/**
 * Run EXPLAIN on a query and return the execution plan summary.
 * Used for pre-execution safety analysis.
 */
export async function explainQuery(connection: DatabaseConnection, sql: string): Promise<string> {
  const prepared = prepareSqlForExecution(sql, 'readonly')
  if (!prepared.isSelect) throw new Error('EXPLAIN 仅支持 SELECT 查询')

  const pool = getPool(connection)
  const [rows] = await queryWithTimeout(pool, `EXPLAIN ${prepared.sql}`, undefined, { forceSessionGuard: true })
  const explainRows = rows as Record<string, unknown>[]

  if (explainRows.length === 0) return 'EXPLAIN 无结果'

  let result = 'EXPLAIN 执行计划:\n'
  for (const row of explainRows) {
    const id = row.id ?? '?'
    const type = row.type ?? '?'  // ALL, index, range, ref, eq_ref, const, system
    const table = row.table ?? '?'
    const possibleKeys = row.possible_keys ?? 'none'
    const key = row.key ?? 'none'
    const rowsEstimate = row.rows ?? '?'
    const extra = row.Extra ?? ''
    result += `  [${id}] ${table}: type=${type}, key=${key}, rows≈${rowsEstimate}, extra=${extra}\n`
  }

  // Warn about full table scans
  const hasFullScan = explainRows.some(r => r.type === 'ALL' && Number(r.rows) > 10000)
  if (hasFullScan) {
    result += '\n⚠️ 检测到全表扫描（type=ALL），查询可能较慢。建议添加合适的 WHERE 条件或索引。'
  }

  return result
}

export async function closePool(connectionId: string) {
  const pool = pools.get(connectionId)
  if (pool) {
    await pool.end()
    pools.delete(connectionId)
  }
  poolFingerprints.delete(connectionId)
  dictCaches.delete(connectionId)
}

/**
 * Query actual data values for a specific column to drive Smart Filter UI controls.
 * Returns MIN/MAX for date columns, DISTINCT values for ENUM/FK columns, and row count.
 */
/**
 * Validate that a column exists in the given table.
 * Used alongside `tableExists` to prevent SQL injection via column name parameters.
 */
async function columnExists(connection: DatabaseConnection, tableName: string, columnName: string): Promise<boolean> {
  const pool = getPool(connection)
  const [rows] = await queryWithTimeout(pool,
    `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [connection.database, tableName, columnName],
  )
  return ((rows as Record<string, unknown>[])[0]?.cnt as number) > 0
}

const FILTER_ENUM_LIMIT = 100

export async function getColumnFilterData(
  connection: DatabaseConnection,
  tableName: string,
  columnName: string,
  options?: { kind?: 'date_range' | 'enum_select' },
): Promise<{
  dataType?: string
  dateMin?: string
  dateMax?: string
  distinctValues?: string[]
  enumOptions?: FilterEnumOption[]
  enumTruncated?: boolean
}> {
  const pool = getPool(connection)

  // Validate table AND column existence to prevent injection
  if (!(await tableExists(connection, tableName))) {
    throw new Error(`表 "${tableName}" 不存在`)
  }
  if (!(await columnExists(connection, tableName, columnName))) {
    throw new Error(`列 "${columnName}" 不存在于表 "${tableName}" 中`)
  }

  const result: {
    dataType?: string
    dateMin?: string
    dateMax?: string
    distinctValues?: string[]
    enumOptions?: FilterEnumOption[]
    enumTruncated?: boolean
  } = {}

  try {
    // Get column metadata (including comment for code->label mapping)
    const [colInfo] = await queryWithTimeout(pool,
      `SELECT DATA_TYPE, COLUMN_TYPE, COLUMN_COMMENT FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [connection.database, tableName, columnName],
    )
    const info = (colInfo as Record<string, unknown>[])[0]
    if (!info) return result

    const dataType = String(info.DATA_TYPE ?? '').toLowerCase()
    const columnType = String(info.COLUMN_TYPE ?? '')
    const columnComment = String(info.COLUMN_COMMENT ?? '')
    result.dataType = dataType

    const isDateType = ['date', 'datetime', 'timestamp'].includes(dataType)
    const schemaEnum = parseMysqlEnumOrSet(columnType)
    const isEnumType = schemaEnum !== null
    const kind = options?.kind

    const shouldQueryDateBounds = kind === 'date_range' || (kind === undefined && isDateType)
    const shouldQueryDistinct = kind === 'enum_select' || (kind === undefined && (isEnumType || !isDateType))

    // MIN/MAX for date-like columns
    if (shouldQueryDateBounds && isDateType) {
      const [rangeRows] = await queryWithTimeout(pool,
        `SELECT MIN(\`${columnName}\`) AS min_val, MAX(\`${columnName}\`) AS max_val FROM \`${tableName}\``,
      )
      const range = (rangeRows as Record<string, unknown>[])[0]
      if (range?.min_val) result.dateMin = String(range.min_val)
      if (range?.max_val) result.dateMax = String(range.max_val)
    }

    // Enum values ordered by frequency with dictionary/comment label enrichment
    if (shouldQueryDistinct) {
      let dbValues: string[] = []
      if (schemaEnum?.kind !== 'set') {
        try {
          // Only exclude empty string on string columns; on numeric columns `col != ''`
          // coerces '' to 0 in MySQL and silently drops status code 0!
          const whereClause = isMysqlStringDataType(dataType)
            ? `WHERE \`${columnName}\` IS NOT NULL AND \`${columnName}\` != ''`
            : `WHERE \`${columnName}\` IS NOT NULL`
          const [distinctRows] = await queryWithTimeout(pool,
            `SELECT \`${columnName}\` AS val, COUNT(*) AS cnt FROM \`${tableName}\`
             ${whereClause}
             GROUP BY \`${columnName}\`
             ORDER BY cnt DESC, \`${columnName}\` ASC
             LIMIT ${FILTER_ENUM_LIMIT + 1}`,
          )
          dbValues = (distinctRows as Record<string, unknown>[])
            .map(r => (r.val === null || r.val === undefined ? '' : String(r.val)))
            .filter(v => v.length > 0)
        } catch (distinctErr) {
          console.warn(`[database] Distinct values query failed for ${tableName}.${columnName}:`, distinctErr)
          dbValues = []
        }
      }

      // Reuse dictionary cache (lazy-init if not populated yet) and column comment mappings
      let dictEntries: DictEntry[] | null = null
      try {
        let cachedDict = dictCaches.get(connection.id)
        if (!cachedDict) {
          const tables = await listTables(connection)
          cachedDict = await getOrInitDictCache(pool, connection, tables)
        }
        if (cachedDict.cache.size > 0) {
          dictEntries = lookupDictEntries(cachedDict.cache, tableName, columnName)
        }
      } catch (dictErr) {
        console.warn('[database] Dict lookup skipped for smart_filter:', dictErr)
      }

      const commentMappings = parseCommentValueMappings(columnComment)
      const built = buildColumnEnumOptions({
        dbValues,
        schemaEnum,
        dictEntries,
        commentMappings,
        limit: FILTER_ENUM_LIMIT,
      })
      result.distinctValues = built.distinctValues
      result.enumOptions = built.enumOptions
      result.enumTruncated = built.enumTruncated
    }
  } catch (err) {
    console.warn('[database] Column filter data query failed:', err)
  }

  return result
}
