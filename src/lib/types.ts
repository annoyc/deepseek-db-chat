export type DbEnv = 'dev' | 'test' | 'staging' | 'prod'

export interface DatabaseConnection {
  id: string
  name: string
  host: string
  port: number
  user: string
  password: string
  database: string
  /** Presence enables TLS with certificate and hostname verification. */
  ssl?: { ca?: string }
  /** Display metadata only. The server identifies managed connections by reserved ID. */
  managed?: 'demo'
  readOnly?: boolean
  env: DbEnv
  createdAt: string
}

export interface ChatSession {
  id: string
  connectionId: string
  title: string
  messages: ChatMessage[]
  createdAt: string
  updatedAt: string
  taskStartTime?: number
  taskEndTime?: number
  executionLog?: ExecutionLogEntry[]
}

export interface ExecutionLogEntry {
  sql: string
  success: boolean
  summary: string
  timestamp: string
}

export type MessagePart =
  | { type: 'thinking'; content: string }
  | { type: 'tool-call'; toolCallIndex: number }
  | { type: 'text'; content: string }

export interface TokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  cachedTokens?: number
  reasoningTokens?: number
  /** Provider-reported monetary cost, set only when the API returns it directly. */
  cost?: number
  costCurrency?: 'USD' | 'CNY'
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  thinking?: string
  toolCalls?: ToolCallInfo[]
  parts?: MessagePart[]
  sqlConfirm?: SqlConfirmInfo
  sqlResult?: SqlResultInfo
  smartFilterConfirm?: SmartFilterConfirmInfo
  smartFilterValues?: Record<number, FilterValue>
  analysisReport?: AnalysisReport
  /** User-visible error message when a turn fails or hits rate limits. */
  error?: string
  /** Suspended agent run behind this message's pending confirmation. Dropped once a newer turn starts. */
  agentState?: { state: unknown; toolCallId: string }
  statusText?: string
  timestamp: string
  answerDuration?: number
  answerQueryCount?: number
  answerModel?: string
  /** Token/cost usage for this single assistant message step. */
  usage?: TokenUsage
  /** Most recent single-step model usage (reflects current context window occupancy). */
  contextUsage?: TokenUsage
  /** Whole-turn aggregated token/cost usage stamped on the final assistant message. */
  answerUsage?: TokenUsage
  feedback?: 'up' | 'down'
  traceId?: string
}

export interface ToolCallInfo {
  id?: string
  name: string
  args: Record<string, unknown>
  result?: string
  error?: string
  status: 'calling' | 'completed' | 'error'
}

export interface SmartFilterConfirmInfo {
  suggestedFilters: SuggestedFilter[]
  status: 'loading' | 'pending' | 'confirmed' | 'done' | 'cancelled' | 'revised'
  error?: string
  revisionFeedback?: string
}

export interface FilterEnumOption {
  /** Authoritative value stored in the database column. */
  value: string
  /** Optional human-readable label (from dictionary table or column comment). */
  label?: string
}

export interface SuggestedFilter {
  type: 'date_range' | 'enum_select' | 'option_select' | 'aggregation'
  table: string
  column: string
  label: string
  dataType: string
  enumValues?: string[]
  /** Structured enum options carrying both stored DB value and optional display label. */
  enumOptions?: FilterEnumOption[]
  /** True when distinct values exceeded the fetched limit (top 100 by frequency). */
  enumTruncated?: boolean
  options?: string[]
  dateMin?: string
  dateMax?: string
  rowCount?: number
  defaultRange?: string
  aggregationOptions?: string[]
  defaultValue?: string
}

export interface FilterValue {
  dateRange?: { start: string; end: string }
  enumValue?: string
  optionValue?: string
  aggregation?: string
}

export interface SqlConfirmInfo {
  sql: string
  explanation: string
  intent_summary?: string
  expected_shape?: string
  status: 'loading' | 'pending' | 'confirmed' | 'cancelled' | 'executed' | 'error' | 'revised'
  error?: string
  revisionFeedback?: string
}

export interface ChartColumnHint {
  labelCol: string
  valueCols: string[]
}

export interface SqlResultInfo {
  columns: string[]
  rows: Record<string, unknown>[]
  rowCount: number
  executionTime: number
  chartColumnHint?: ChartColumnHint
  executedSql?: string
  truncated?: boolean
  maxRows?: number
  resultLimitApplied?: boolean
}

export interface AnalysisMetric {
  name: string
  value: string
  unit?: string
  trend?: 'up' | 'down' | 'stable'
  changePercent?: number
  highlight?: boolean
}

export interface AnalysisReport {
  summary: string
  metrics: AnalysisMetric[]
  chartSuggestion?: {
    type: 'bar' | 'line' | 'pie' | 'area' | 'table'
    xAxis?: string
    yAxis?: string
    labelCol?: string
    valueCols?: string[]
    reason: string
  }
  nextQueries?: string[]
}

export type StreamChunk =
  | { type: 'thinking'; content: string }
  | { type: 'text'; content: string }
  | { type: 'tool-call-start'; name: string; args: Record<string, unknown> }
  | { type: 'tool-call-end'; name: string; result: string; error?: string }
  /** Sent right before a confirmation request; echo it back to resume the same agent run. */
  | { type: 'agent-suspended'; state: unknown; toolCallId: string }
  | { type: 'sql-confirm'; sql: string; explanation: string; intent_summary?: string; expected_shape?: string }
  | { type: 'sql-result'; data: SqlResultInfo }
  | { type: 'smart-filter-confirm'; suggestedFilters: SuggestedFilter[] }
  | { type: 'analysis-report'; report: AnalysisReport }
  | { type: 'status'; message: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'context-usage'; usage: TokenUsage }
  | { type: 'trace'; traceId: string }
  | { type: 'error'; message: string }
  | { type: 'finish' }
