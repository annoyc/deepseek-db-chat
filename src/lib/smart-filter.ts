import type { FilterEnumOption, FilterValue, SuggestedFilter } from './types'

const RANGE_DAYS: Record<string, number> = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '1y': 365,
}

const YMD_PREFIX_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[\sT])/

/**
 * Parse a YYYY-MM-DD (or timestamp) string into a local calendar midnight Date.
 * Avoids `new Date('YYYY-MM-DD')` UTC parsing, which shifts dates in negative offsets.
 */
export function parseLocalDate(value: string | undefined | null): Date | null {
  if (!value) return null
  const trimmed = value.trim()
  const match = YMD_PREFIX_RE.exec(trimmed)
  if (match) {
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    const date = new Date(year, month - 1, day)
    if (
      date.getFullYear() === year &&
      date.getMonth() === month - 1 &&
      date.getDate() === day
    ) {
      return date
    }
    return null
  }
  const fallback = new Date(trimmed)
  if (Number.isNaN(fallback.getTime())) return null
  return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate())
}

/** Format a local Date as YYYY-MM-DD. */
export function formatLocalDate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** Calendar-safe day offset (handles DST transitions accurately). */
export function addLocalDays(date: Date, days: number): Date {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  copy.setDate(copy.getDate() + days)
  return copy
}

export function parseRangeDays(range?: string): number {
  return RANGE_DAYS[range ?? '7d'] ?? 7
}

export interface DateRangeBounds {
  minDate: Date | null
  maxDate: Date | null
  /** Effective end date anchored to real data when maxDate predates today. */
  anchorEnd: Date
}

export function resolveDateRangeBounds(
  dateMin?: string,
  dateMax?: string,
  now: Date = new Date(),
): DateRangeBounds {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const parsedMin = parseLocalDate(dateMin)
  const parsedMax = parseLocalDate(dateMax)
  const minDate = parsedMin && parsedMax && parsedMin > parsedMax ? parsedMax : parsedMin
  const maxDate = parsedMin && parsedMax && parsedMin > parsedMax ? parsedMin : parsedMax

  // Anchor to maxDate when the dataset is historical (or starts in the future),
  // so default selections never land outside the table's actual date span.
  let anchorEnd = today
  if (maxDate && maxDate < today) {
    anchorEnd = maxDate
  } else if (minDate && minDate > today) {
    anchorEnd = maxDate ?? minDate
  }

  return { minDate, maxDate, anchorEnd }
}

/**
 * Compute a quick-pick or default date range anchored to available data bounds.
 * Supports '7d', '30d', '90d', '1y', and 'all'.
 */
export function resolveQuickPickRange(
  range: string | undefined,
  bounds: DateRangeBounds,
): { start: string; end: string } {
  if (range === 'all' && bounds.minDate && bounds.maxDate) {
    return {
      start: formatLocalDate(bounds.minDate),
      end: formatLocalDate(bounds.maxDate),
    }
  }
  const days = parseRangeDays(range)
  const end = bounds.anchorEnd
  let start = addLocalDays(end, -days)
  if (bounds.minDate && start < bounds.minDate) {
    start = bounds.minDate
  }
  if (start > end) {
    start = end
  }
  return {
    start: formatLocalDate(start),
    end: formatLocalDate(end),
  }
}

const NUMERIC_DATA_TYPES = new Set([
  'tinyint', 'smallint', 'mediumint', 'int', 'integer', 'bigint',
  'decimal', 'numeric', 'float', 'double', 'real', 'bit',
])

const STRING_DATA_TYPES = new Set([
  'char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext',
])

const PLAIN_NUMBER_RE = /^-?\d+(?:\.\d+)?$/

export function isMysqlNumericDataType(dataType: string | undefined): boolean {
  return Boolean(dataType && NUMERIC_DATA_TYPES.has(dataType.toLowerCase()))
}

export function isMysqlStringDataType(dataType: string | undefined): boolean {
  return Boolean(dataType && STRING_DATA_TYPES.has(dataType.toLowerCase()))
}

/**
 * Parse MySQL ENUM(...) or SET(...) option values from COLUMN_TYPE.
 * Handles escaped single quotes ('') and commas inside quoted literals.
 */
export function parseMysqlEnumOrSet(columnType: string): { kind: 'enum' | 'set'; values: string[] } | null {
  const match = String(columnType).trim().match(/^(enum|set)\(([\s\S]+)\)$/i)
  if (!match) return null
  const kind = match[1].toLowerCase() as 'enum' | 'set'
  const inner = match[2]
  const values: string[] = []
  const literalRe = /'((?:''|\\'|[^'])*)'/g
  let m: RegExpExecArray | null
  while ((m = literalRe.exec(inner)) !== null) {
    const unescaped = m[1].replace(/''/g, "'").replace(/\\'/g, "'")
    if (unescaped.length > 0) values.push(unescaped)
  }
  return values.length > 0 ? { kind, values } : null
}

/**
 * Extract numeric code -> label mappings from column comments.
 * Examples:
 *   "状态：0=正常,1=禁用,2=注销"
 *   "类型(1:普通 2:VIP 3:企业)"
 *   "0-未审核 1-已审核 2-已拒绝"
 */
export function parseCommentValueMappings(comment: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!comment) return map
  const mappingPattern = /(\d+)\s*[=:：\-]\s*([^\d,;，；、\s()（）][^,;，；、\d()（）]*)/g
  let match: RegExpExecArray | null
  while ((match = mappingPattern.exec(comment)) !== null) {
    const code = match[1]
    const label = match[2].trim()
    if (label && !map.has(code)) {
      map.set(code, label)
    }
  }
  return map.size >= 2 ? map : new Map()
}

/** Normalize legacy `enumValues` and structured `enumOptions` into a single list. */
export function normalizeEnumOptions(
  filter: Pick<SuggestedFilter, 'enumOptions' | 'enumValues'>,
): FilterEnumOption[] {
  if (filter.enumOptions && filter.enumOptions.length > 0) {
    return filter.enumOptions
  }
  return (filter.enumValues ?? []).map((value) => ({ value }))
}

/**
 * Validate an LLM-proposed defaultValue against authoritative database enum options.
 * Maps a matching label back to its stored DB value, and falls back to '' ("all")
 * when the LLM hallucinated a value not present in the database.
 */
export function resolveInitialEnumValue(
  defaultValue: string | undefined,
  options: FilterEnumOption[],
): string {
  const raw = defaultValue?.trim()
  if (!raw) return ''
  if (options.length === 0) return ''

  const exactValue = options.find((opt) => opt.value === raw)
  if (exactValue) return exactValue.value

  const rawLower = raw.toLowerCase()
  const caseInsensitiveValue = options.find((opt) => opt.value.toLowerCase() === rawLower)
  if (caseInsensitiveValue) return caseInsensitiveValue.value

  const byLabel = options.find((opt) => opt.label && opt.label.trim().toLowerCase() === rawLower)
  if (byLabel) return byLabel.value

  return ''
}

export interface ColumnEnumBuildInput {
  /** Distinct values queried from the table (typically ordered by frequency DESC). */
  dbValues: string[]
  /** Parsed MySQL ENUM/SET definition from COLUMN_TYPE, if any. */
  schemaEnum?: { kind: 'enum' | 'set'; values: string[] } | null
  /** Authoritative dictionary entries matched for this column (highest label priority). */
  dictEntries?: Array<{ value: string; label: string }> | null
  /** Numeric code -> label mappings extracted from this column's own COLUMN_COMMENT. */
  commentMappings?: Map<string, string> | null
  /** Maximum number of distinct values kept from the DB query. */
  limit?: number
}

/**
 * Assemble authoritative value + display label enum options from DB data,
 * schema ENUM/SET definitions, dictionary tables, and column comments.
 */
export function buildColumnEnumOptions(input: ColumnEnumBuildInput): {
  enumOptions: FilterEnumOption[]
  distinctValues: string[]
  enumTruncated: boolean
} {
  const limit = input.limit ?? 100
  const labelByValue = new Map<string, string>()

  if (input.commentMappings) {
    for (const [value, label] of input.commentMappings) {
      labelByValue.set(value, label)
    }
  }
  if (input.dictEntries) {
    for (const entry of input.dictEntries) {
      if (entry.value !== '' && entry.label) {
        labelByValue.set(entry.value, entry.label)
      }
    }
  }

  // SET columns store comma-separated combinations; expose individual schema members instead.
  if (input.schemaEnum?.kind === 'set') {
    const enumOptions: FilterEnumOption[] = input.schemaEnum.values.map((value) => {
      const label = labelByValue.get(value)
      return label && label !== value ? { value, label } : { value }
    })
    return {
      enumOptions,
      distinctValues: enumOptions.map((o) => o.value),
      enumTruncated: false,
    }
  }

  const enumTruncated = input.dbValues.length > limit
  const baseValues = enumTruncated ? input.dbValues.slice(0, limit) : input.dbValues

  const seen = new Set<string>()
  const orderedValues: string[] = []
  const pushUnique = (val: string) => {
    if (val === '' || seen.has(val)) return
    seen.add(val)
    orderedValues.push(val)
  }

  for (const val of baseValues) pushUnique(val)

  // Append defined ENUM members that currently have 0 rows in the table.
  if (input.schemaEnum?.kind === 'enum') {
    for (const val of input.schemaEnum.values) pushUnique(val)
  }

  // Append code values explicitly documented in this column's own comment (even if 0 rows currently).
  if (input.commentMappings && !enumTruncated) {
    for (const code of input.commentMappings.keys()) pushUnique(code)
  }

  const enumOptions: FilterEnumOption[] = orderedValues.map((value) => {
    const label = labelByValue.get(value)
    return label && label !== value ? { value, label } : { value }
  })

  return {
    enumOptions,
    distinctValues: orderedValues,
    enumTruncated,
  }
}

function escapeSqlSingleQuotes(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * Build an enhanced prompt from smart filter values.
 * Uses a half-open upper bound (`< nextDay`) for date ranges so DATETIME/TIMESTAMP
 * columns include the entire end day while remaining index-friendly.
 */
export function buildSmartFilterPrompt(
  originalQuery: string,
  filters: SuggestedFilter[],
  values: Record<number, FilterValue>,
): string {
  const paramLines: string[] = []

  for (const [index, filter] of filters.entries()) {
    const fv = values[index]
    if (!fv) continue

    switch (filter.type) {
      case 'date_range':
        if (fv.dateRange) {
          const endDate = parseLocalDate(fv.dateRange.end)
          if (endDate) {
            const nextDay = formatLocalDate(addLocalDays(endDate, 1))
            paramLines.push(
              `- 时间范围: ${filter.table}.${filter.column} >= '${fv.dateRange.start}' AND ${filter.table}.${filter.column} < '${nextDay}'（包含 ${fv.dateRange.start} 至 ${fv.dateRange.end} 全天）`,
            )
          } else {
            paramLines.push(
              `- 时间范围: ${filter.table}.${filter.column} BETWEEN '${escapeSqlSingleQuotes(fv.dateRange.start)}' AND '${escapeSqlSingleQuotes(fv.dateRange.end)}'`,
            )
          }
        }
        break
      case 'enum_select':
        if (fv.enumValue !== undefined && fv.enumValue !== '') {
          const enumOptions = normalizeEnumOptions(filter)
          const matched = enumOptions.find((opt) => opt.value === fv.enumValue)
          const labelNote = matched?.label && matched.label !== matched.value ? `（${matched.label}）` : ''
          const dt = filter.dataType?.toLowerCase()
          if (dt === 'set') {
            paramLines.push(
              `- 筛选条件: FIND_IN_SET('${escapeSqlSingleQuotes(fv.enumValue)}', ${filter.table}.${filter.column}) > 0${labelNote}`,
            )
          } else if (isMysqlNumericDataType(dt) && PLAIN_NUMBER_RE.test(fv.enumValue)) {
            paramLines.push(
              `- 筛选条件: ${filter.table}.${filter.column} = ${fv.enumValue}${labelNote}`,
            )
          } else {
            paramLines.push(
              `- 筛选条件: ${filter.table}.${filter.column} = '${escapeSqlSingleQuotes(fv.enumValue)}'${labelNote}`,
            )
          }
        }
        break
      case 'option_select':
        if (fv.optionValue) {
          paramLines.push(`- ${filter.label}: ${fv.optionValue}`)
        }
        break
      case 'aggregation':
        if (fv.aggregation) {
          const groupByHint: Record<string, string> = {
            '按日': `DATE(${filter.table}.${filter.column})`,
            '按周': `YEARWEEK(${filter.table}.${filter.column})`,
            '按月': `DATE_FORMAT(${filter.table}.${filter.column}, '%Y-%m')`,
            '按季度': `CONCAT(YEAR(${filter.table}.${filter.column}), '-Q', QUARTER(${filter.table}.${filter.column}))`,
            '按年': `YEAR(${filter.table}.${filter.column})`,
          }
          const groupExpr = groupByHint[fv.aggregation] ?? fv.aggregation
          paramLines.push(`- 聚合方式: ${fv.aggregation} (GROUP BY ${groupExpr})`)
        }
        break
    }
  }

  if (paramLines.length === 0) return '请继续帮我查询。'

  return `用户已确认筛选参数，请基于以下结构化参数生成精确的 SQL 查询：\n\n原始查询: ${originalQuery}\n\n[筛选参数]\n${paramLines.join('\n')}`
}
