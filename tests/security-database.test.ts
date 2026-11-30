import test from 'node:test'
import assert from 'node:assert/strict'
import mysql from 'mysql2/promise'
import { closePool, executeQuery, explainQuery, listTables } from '@/server/database'
import { sqlExecutionError } from '@/server/database-connection'
import type { DatabaseConnection } from '@/lib/types'

const connection: DatabaseConnection = {
  id: 'security-offline-fixture', name: 'offline mock', host: 'never-connect.invalid',
  port: 3306, user: 'fixture', password: 'synthetic', database: 'sandbox', env: 'prod', createdAt: '2026-10-21',
}

function isSessionSetupSql(sql: string): boolean {
  return sql.startsWith('SET SESSION ')
}

test('final database boundary denies forbidden writes before opening a pool', async (t) => {
  const poolMock = t.mock.method(mysql, 'createPool', () => { throw new Error('unexpected database access') })
  await assert.rejects(executeQuery(connection, 'UPDATE users SET active=0', 'write'), /不允许/)
  await assert.rejects(executeQuery(connection, 'SELECT 1 /*!50000 , SLEEP(1) */'), /可执行注释/)
  assert.equal(poolMock.mock.callCount(), 0)
})

test('query results are capped, carry executed SQL, and report actual truncation', async (t) => {
  let returnedRows = Array.from({ length: 501 }, (_, id) => ({ id: String(id) }))
  const recordedSql: string[] = []
  let actualSql = ''
  let poolOptions: any
  let releases = 0
  const fakeConnection = {
    query: async (options: { sql: string }) => {
      recordedSql.push(options.sql)
      if (isSessionSetupSql(options.sql)) return [[], []]
      actualSql = options.sql
      return [returnedRows, [{ name: 'id' }]]
    },
    release: () => { releases++ },
  }
  t.mock.method(mysql, 'createPool', (options: unknown) => {
    poolOptions = options
    return { getConnection: async () => fakeConnection, end: async () => {} } as any
  })
  try {
    const result = await executeQuery(connection, '/* report */ SELECT id FROM users LIMIT 99999')
    assert.equal(result.rowCount, 500)
    assert.equal(result.rows.length, 500)
    assert.equal(result.truncated, true)
    assert.equal(result.maxRows, 500)
    assert.equal(result.resultLimitApplied, true)
    assert.equal(result.executedSql, actualSql)
    assert.match(actualSql, /LIMIT 501$/)
    assert.deepEqual(recordedSql.slice(0, 2), [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
    ])
    assert.equal(poolOptions.supportBigNumbers, true)
    assert.equal(poolOptions.bigNumberStrings, true)
    returnedRows = returnedRows.slice(0, 500)
    const exact = await executeQuery(connection, 'SELECT id FROM users')
    assert.equal(exact.truncated, false)
    assert.equal(exact.rowCount, 500)
    assert.equal(releases, 2)
  } finally {
    await closePool(connection.id)
  }
})

test('aborted queries destroy their connection rather than release it into the pool', async (t) => {
  const abort = new AbortController()
  let onStarted: () => void = () => {}
  const started = new Promise<void>(resolve => { onStarted = resolve })
  let destroyed = 0
  let released = 0
  const conn = { ...connection, id: 'security-cancel-fixture' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      // Match mysql2's behavior: closing a connection need not settle the pending query.
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        return new Promise(() => { onStarted() })
      },
      destroy: () => { destroyed++ },
      release: () => { released++ },
    }),
    end: async () => {},
  }) as any)
  try {
    const result = executeQuery(conn, 'SELECT * FROM users', 'readonly', abort.signal)
    const rejected = assert.rejects(result, /SQL 请求已取消/)
    await started
    abort.abort()
    await rejected
    assert.equal(destroyed, 1)
    assert.equal(released, 0)
  } finally {
    await closePool(conn.id)
  }
})

test('a timed out query destroys its connection', async (t) => {
  let destroyed = 0
  let released = 0
  const conn = { ...connection, id: 'security-timeout-fixture' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        throw Object.assign(new Error('mock timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
      },
      destroy: () => { destroyed++ },
      release: () => { released++ },
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(executeQuery(conn, 'SELECT * FROM users'), /mock timeout/)
    assert.equal(destroyed, 1)
    assert.equal(released, 0)
  } finally {
    await closePool(conn.id)
  }
})

test('metadata queries use the shared deadline and dispose of timed out connections', async (t) => {
  let destroyed = 0
  let released = 0
  const seenSql: string[] = []
  const conn = { ...connection, id: 'security-metadata-timeout-fixture' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string; timeout: number }) => {
        assert.equal(options.timeout, 30_000)
        seenSql.push(options.sql)
        if (isSessionSetupSql(options.sql)) return [[], []]
        assert.equal(options.sql, 'SHOW TABLES')
        throw Object.assign(new Error('mock metadata timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
      },
      destroy: () => { destroyed++ },
      release: () => { released++ },
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(listTables(conn), /mock metadata timeout/)
    assert.deepEqual(seenSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SHOW TABLES',
    ])
    assert.equal(destroyed, 1)
    assert.equal(released, 0)
  } finally {
    await closePool(conn.id)
  }
})

test('an aborted write explicitly reports that rollback is not guaranteed', async (t) => {
  const previousEnabled = process.env.SQL_WRITE_ENABLED
  const previousAllowlist = process.env.SQL_WRITE_ALLOWLIST
  process.env.SQL_WRITE_ENABLED = 'true'
  process.env.SQL_WRITE_ALLOWLIST = 'never-connect.invalid:3306/sandbox'
  const abort = new AbortController()
  const conn = { ...connection, id: 'security-write-cancel-fixture', env: 'dev' as const }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        abort.abort()
        return [{ affectedRows: 1, insertId: 0, changedRows: 1 }, undefined]
      },
      destroy: () => {},
      release: () => { throw new Error('aborted connection must not be released') },
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(executeQuery(conn, 'UPDATE users SET active=0 WHERE id=1', 'write', abort.signal), /不代表回滚/)
  } finally {
    await closePool(conn.id)
    if (previousEnabled === undefined) delete process.env.SQL_WRITE_ENABLED
    else process.env.SQL_WRITE_ENABLED = previousEnabled
    if (previousAllowlist === undefined) delete process.env.SQL_WRITE_ALLOWLIST
    else process.env.SQL_WRITE_ALLOWLIST = previousAllowlist
  }
})

test('read-only session guard fails closed when SET SESSION TRANSACTION READ ONLY fails', async (t) => {
  const seenSql: string[] = []
  let released = 0
  const conn = { ...connection, id: 'security-readonly-failclosed' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string }) => {
        seenSql.push(options.sql)
        if (options.sql === 'SET SESSION TRANSACTION READ ONLY') {
          throw new Error('session read-only denied')
        }
        return [[{ id: 1 }], [{ name: 'id' }]]
      },
      destroy: () => {},
      release: () => { released++ },
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(executeQuery(conn, 'SELECT 1'), /session read-only denied/)
    assert.deepEqual(seenSql, ['SET SESSION TRANSACTION READ ONLY'])
    assert.equal(released, 1)
  } finally {
    await closePool(conn.id)
  }
})

test('authorized writes enable READ WRITE only for DML and always restore READ ONLY before release', async (t) => {
  const previousEnabled = process.env.SQL_WRITE_ENABLED
  const previousAllowlist = process.env.SQL_WRITE_ALLOWLIST
  process.env.SQL_WRITE_ENABLED = 'true'
  process.env.SQL_WRITE_ALLOWLIST = 'never-connect.invalid:3306/sandbox'
  const seenSql: string[] = []
  let failReset = false
  let released = 0
  let destroyed = 0
  const conn = { ...connection, id: 'security-write-session-reset', env: 'dev' as const }
  const sharedPooledConn = {
    query: async (options: { sql: string }) => {
      seenSql.push(options.sql)
      if (failReset && options.sql === 'SET SESSION TRANSACTION READ ONLY') {
        throw new Error('reset failed')
      }
      if (isSessionSetupSql(options.sql)) return [[], []]
      if (options.sql.startsWith('SELECT')) return [[{ id: 1 }], [{ name: 'id' }]]
      return [{ affectedRows: 1, insertId: 0, changedRows: 1 }, undefined]
    },
    destroy: () => { destroyed++ },
    release: () => { released++ },
  }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => sharedPooledConn,
    end: async () => {},
  }) as any)
  try {
    // Even with write permission granted, SELECT stays strictly READ ONLY.
    await executeQuery(conn, 'SELECT id FROM users', 'write')
    assert.deepEqual(seenSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SELECT id FROM users LIMIT 501',
    ])

    seenSql.length = 0
    await executeQuery(conn, 'UPDATE users SET active=0 WHERE id=1', 'write')
    assert.deepEqual(seenSql, [
      'SET SESSION TRANSACTION READ WRITE',
      'SET SESSION max_execution_time = 30000',
      'UPDATE users SET active=0 WHERE id=1',
      'SET SESSION TRANSACTION READ ONLY',
    ])
    assert.equal(released, 2)
    assert.equal(destroyed, 0)

    // If restoring READ ONLY after a write fails, the connection is destroyed rather than returned in READ WRITE mode.
    failReset = true
    await executeQuery(conn, 'UPDATE users SET active=1 WHERE id=1', 'write')
    assert.equal(destroyed, 1)
    assert.equal(released, 2)
  } finally {
    await closePool(conn.id)
    if (previousEnabled === undefined) delete process.env.SQL_WRITE_ENABLED
    else process.env.SQL_WRITE_ENABLED = previousEnabled
    if (previousAllowlist === undefined) delete process.env.SQL_WRITE_ALLOWLIST
    else process.env.SQL_WRITE_ALLOWLIST = previousAllowlist
  }
})

test('server execution timeout falls back to MariaDB max_statement_time and caches unsupported servers per pool', async (t) => {
  const mariaConn = { ...connection, id: 'security-mariadb-timeout-fallback' }
  const mariaSql: string[] = []
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string }) => {
        mariaSql.push(options.sql)
        if (options.sql.includes('max_execution_time')) {
          throw Object.assign(new Error("Unknown system variable 'max_execution_time'"), {
            code: 'ER_UNKNOWN_SYSTEM_VARIABLE',
            errno: 1193,
          })
        }
        if (isSessionSetupSql(options.sql)) return [[], []]
        return [[{ ok: 1 }], [{ name: 'ok' }]]
      },
      destroy: () => {},
      release: () => {},
    }),
    end: async () => {},
  }) as any)
  try {
    await executeQuery(mariaConn, 'SELECT 1')
    await executeQuery(mariaConn, 'SELECT 2')
    assert.deepEqual(mariaSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SET SESSION max_statement_time = 30',
      'SELECT 1 LIMIT 501',
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_statement_time = 30',
      'SELECT 2 LIMIT 501',
    ])
  } finally {
    await closePool(mariaConn.id)
  }

  const unsupportedConn = { ...connection, id: 'security-unsupported-timeout-fallback' }
  const unsupportedSql: string[] = []
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      query: async (options: { sql: string }) => {
        unsupportedSql.push(options.sql)
        if (options.sql.includes('max_execution_time') || options.sql.includes('max_statement_time')) {
          throw Object.assign(new Error('Unknown system variable'), {
            code: 'ER_UNKNOWN_SYSTEM_VARIABLE',
            errno: 1193,
          })
        }
        if (isSessionSetupSql(options.sql)) return [[], []]
        return [[{ ok: 1 }], [{ name: 'ok' }]]
      },
      destroy: () => {},
      release: () => {},
    }),
    end: async () => {},
  }) as any)
  try {
    await executeQuery(unsupportedConn, 'SELECT 1')
    await executeQuery(unsupportedConn, 'SELECT 2')
    assert.deepEqual(unsupportedSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SET SESSION max_statement_time = 30',
      'SELECT 1 LIMIT 501',
      'SET SESSION TRANSACTION READ ONLY',
      'SELECT 2 LIMIT 501',
    ])
  } finally {
    await closePool(unsupportedConn.id)
  }
})

test('aborted and client-timed-out queries issue best-effort KILL QUERY while server ER_QUERY_TIMEOUT keeps connection healthy', async (t) => {
  const killSql: string[] = []
  let killerDestroyed = 0
  let killShouldFail = false
  t.mock.method(mysql, 'createConnection', async () => ({
    query: async (options: { sql: string }) => {
      killSql.push(options.sql)
      if (killShouldFail) {
        throw Object.assign(new Error('Unknown thread id'), { code: 'ER_NO_SUCH_THREAD', errno: 1094 })
      }
      return [[], []]
    },
    destroy: () => { killerDestroyed++ },
  }) as any)

  // 1) Abort triggers KILL QUERY <threadId>
  const abort = new AbortController()
  let onStarted: () => void = () => {}
  const started = new Promise<void>(resolve => { onStarted = resolve })
  const abortConn = { ...connection, id: 'security-kill-on-abort' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      threadId: 4242,
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        return new Promise(() => { onStarted() })
      },
      destroy: () => {},
      release: () => {},
    }),
    end: async () => {},
  }) as any)
  try {
    const promise = executeQuery(abortConn, 'SELECT * FROM large_table', 'readonly', abort.signal)
    const rejected = assert.rejects(promise, /SQL 请求已取消/)
    await started
    abort.abort()
    await rejected
    assert.deepEqual(killSql, ['KILL QUERY 4242'])
    assert.equal(killerDestroyed, 1)
  } finally {
    await closePool(abortConn.id)
  }

  // 2) Client timeout on metadata query triggers KILL QUERY and tolerates ER_NO_SUCH_THREAD
  killSql.length = 0
  killShouldFail = true
  const timeoutConn = { ...connection, id: 'security-kill-on-timeout' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      threadId: 9001,
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        throw Object.assign(new Error('mock client timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
      },
      destroy: () => {},
      release: () => {},
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(listTables(timeoutConn), /mock client timeout/)
    assert.deepEqual(killSql, ['KILL QUERY 9001'])
    assert.equal(killerDestroyed, 2)
  } finally {
    await closePool(timeoutConn.id)
  }

  // 3) Server-side ER_QUERY_TIMEOUT already terminated the query: keep connection healthy, skip KILL QUERY
  killSql.length = 0
  killShouldFail = false
  let serverTimeoutDestroyed = 0
  let serverTimeoutReleased = 0
  const serverTimeoutConn = { ...connection, id: 'security-server-query-timeout' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => ({
      threadId: 7777,
      query: async (options: { sql: string }) => {
        if (isSessionSetupSql(options.sql)) return [[], []]
        throw Object.assign(new Error('Query execution was interrupted, maximum statement execution time exceeded'), {
          code: 'ER_QUERY_TIMEOUT',
          errno: 3024,
        })
      },
      destroy: () => { serverTimeoutDestroyed++ },
      release: () => { serverTimeoutReleased++ },
    }),
    end: async () => {},
  }) as any)
  try {
    await assert.rejects(executeQuery(serverTimeoutConn, 'SELECT * FROM large_table'), /maximum statement execution time/)
    assert.deepEqual(killSql, [])
    assert.equal(serverTimeoutDestroyed, 0)
    assert.equal(serverTimeoutReleased, 1)
  } finally {
    await closePool(serverTimeoutConn.id)
  }
})

test('explainQuery forces fresh read-only session guard and metadata queries reuse guard per connection until error', async (t) => {
  const seenSql: string[] = []
  let shouldFailNextShow = false
  const sharedConn = {
    query: async (options: { sql: string }) => {
      seenSql.push(options.sql)
      if (isSessionSetupSql(options.sql)) return [[], []]
      if (options.sql === 'SHOW TABLES') {
        if (shouldFailNextShow) {
          shouldFailNextShow = false
          throw new Error('temporary error')
        }
        return [[{ Tables_in_sandbox: 'users' }], []]
      }
      return [[{ id: 1, table: 'users', type: 'ref', key: 'idx_id', rows: 10, Extra: '' }], []]
    },
    destroy: () => {},
    release: () => {},
  }
  const conn = { ...connection, id: 'security-explain-and-cache' }
  t.mock.method(mysql, 'createPool', () => ({
    getConnection: async () => sharedConn,
    end: async () => {},
  }) as any)
  try {
    // First metadata call configures session guard; second on same pooled connection reuses it.
    await listTables(conn)
    await listTables(conn)
    assert.deepEqual(seenSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SHOW TABLES',
      'SHOW TABLES',
    ])

    // explainQuery executes AI-generated SQL so it always re-applies session guard.
    seenSql.length = 0
    await explainQuery(conn, 'SELECT * FROM users')
    assert.deepEqual(seenSql, [
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'EXPLAIN SELECT * FROM users LIMIT 501',
    ])

    // After any error, cached session state is cleared so the next metadata query re-applies guardrails.
    seenSql.length = 0
    shouldFailNextShow = true
    await assert.rejects(listTables(conn), /temporary error/)
    await listTables(conn)
    assert.deepEqual(seenSql, [
      'SHOW TABLES',
      'SET SESSION TRANSACTION READ ONLY',
      'SET SESSION max_execution_time = 30000',
      'SHOW TABLES',
    ])
  } finally {
    await closePool(conn.id)
  }
})

test('sqlExecutionError surfaces clear guidance for server timeout, client timeout and read-only session blocks', () => {
  assert.match(
    sqlExecutionError(Object.assign(new Error('raw driver text'), { code: 'ER_QUERY_TIMEOUT', errno: 3024 })),
    /服务端执行时间上限（30 秒）/,
  )
  assert.match(
    sqlExecutionError(Object.assign(new Error('raw driver text'), { code: 'ER_STATEMENT_TIMEOUT', errno: 1969 })),
    /服务端执行时间上限（30 秒）/,
  )
  assert.match(
    sqlExecutionError(Object.assign(new Error('raw driver text'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })),
    /断开连接并尝试终止服务端查询/,
  )
  assert.match(
    sqlExecutionError(Object.assign(new Error('raw driver text'), { code: 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION', errno: 1792 })),
    /只读保护模式/,
  )
  assert.equal(sqlExecutionError(new Error("Unknown column 'foo' in 'field list'")), "Unknown column 'foo' in 'field list'")
})
