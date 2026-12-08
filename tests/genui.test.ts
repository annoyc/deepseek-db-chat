import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseAnalysisReport, formatAnalysisReportForCheck } from '../src/lib/analysis-report'
import {
  buildColumnEnumOptions,
  buildSmartFilterPrompt,
  formatLocalDate,
  isMysqlNumericDataType,
  isMysqlStringDataType,
  parseCommentValueMappings,
  parseLocalDate,
  parseMysqlEnumOrSet,
  resolveDateRangeBounds,
  resolveInitialEnumValue,
  resolveQuickPickRange,
} from '../src/lib/smart-filter'
import { createChatEventMapper } from '../src/server/chat-events'
import { AnalysisReportCard } from '../src/components/chat/AnalysisReportCard'
import { ResultTable } from '../src/components/chat/ResultTable'
import { extractVizItems } from '../src/components/chat/VisualizationPanel'
import type { AnalysisReport, ChatMessage, SqlResultInfo } from '../src/lib/types'

test('parseAnalysisReport validates schema, supports area charts, and rejects malformed payloads', () => {
  const valid = parseAnalysisReport({
    summary: '交易量呈上升趋势',
    metrics: [{ name: '总电量', value: 1250, unit: 'MWh', highlight: true, trend: 'up', changePercent: 12.5 }],
    chartSuggestion: { type: 'area', labelCol: 'day', valueCols: ['volume'], reason: '连续日期趋势适合面积图' },
    nextQueries: ['按省份拆分'],
  })
  assert.ok(valid)
  assert.equal(valid.metrics[0].value, '1250')
  assert.equal(valid.metrics[0].highlight, true)
  assert.equal(valid.chartSuggestion?.type, 'area')

  // Missing metrics defaults to an empty array instead of crashing the card.
  const withoutMetrics = parseAnalysisReport({ summary: '仅有总结' })
  assert.deepEqual(withoutMetrics?.metrics, [])

  // Malformed payloads return null and are dropped by chat-events.
  assert.equal(parseAnalysisReport(null), null)
  assert.equal(parseAnalysisReport({ metrics: [] }), null)
  assert.equal(parseAnalysisReport({ summary: 'bad chart', chartSuggestion: { type: 'radar' } }), null)

  const map = createChatEventMapper()
  map({
    type: 'tool-call',
    step: 1,
    toolCalls: [{ id: 'r-bad', type: 'function', function: { name: 'report_analysis', arguments: JSON.stringify({ metrics: 'broken' }) } }],
  })
  const events = map({ type: 'tool-result', step: 1, toolCallId: 'r-bad', name: 'report_analysis', content: '', data: 'ok' })
  assert.equal(events.some((e) => e.type === 'analysis-report'), false)
})

test('formatAnalysisReportForCheck includes summary and metric figures for hallucination checks', () => {
  const text = formatAnalysisReportForCheck({
    summary: '本月订单增长明显',
    metrics: [
      { name: '订单量', value: '1,247', unit: '笔', trend: 'up', changePercent: 12.5 },
      { name: '客单价', value: '88.5', unit: '元' },
    ],
  })
  assert.ok(text.includes('本月订单增长明显'))
  assert.ok(text.includes('订单量: 1,247 笔 (+12.5%)'))
  assert.ok(text.includes('客单价: 88.5 元'))
})

test('AnalysisReportCard renders highlight styling and optional chart reason without duplicating ResultChart', () => {
  const report: AnalysisReport = {
    summary: '峰值出现在周三',
    metrics: [
      { name: '峰值电量', value: '500', unit: 'MWh', highlight: true },
      { name: '均值', value: '320', unit: 'MWh' },
    ],
    chartSuggestion: { type: 'line', labelCol: 'day', valueCols: ['mwh'], reason: '按日趋势适合折线图' },
  }
  const withReason = renderToStaticMarkup(createElement(AnalysisReportCard, { report, showChartReason: true }))
  assert.ok(withReason.includes('峰值电量'))
  assert.ok(withReason.includes('border-primary/35'))
  assert.ok(withReason.includes('视图建议：按日趋势适合折线图'))
  // No duplicate chart toolbar inside AnalysisReportCard.
  assert.equal(withReason.includes('柱状图'), false)

  const withoutReason = renderToStaticMarkup(createElement(AnalysisReportCard, { report, showChartReason: false }))
  assert.equal(withoutReason.includes('视图建议：'), false)

  // Defensive against runtime-malformed props without metrics array.
  const brokenReport = { summary: '兜底测试' } as unknown as AnalysisReport
  const safeHtml = renderToStaticMarkup(createElement(AnalysisReportCard, { report: brokenReport }))
  assert.ok(safeHtml.includes('兜底测试'))
})

test('ResultTable hides its inline chart tab when a primary chart is already displayed above it', () => {
  const result: SqlResultInfo = {
    columns: ['region', 'amount'],
    rows: [
      { region: '华东', amount: 100 },
      { region: '华南', amount: 200 },
    ],
    rowCount: 2,
    executionTime: 10,
  }
  const defaultHtml = renderToStaticMarkup(createElement(ResultTable, { result }))
  assert.ok(defaultHtml.includes('>图表<'))

  const hiddenChartHtml = renderToStaticMarkup(createElement(ResultTable, { result, hideChartTab: true }))
  assert.equal(hiddenChartHtml.includes('>图表<'), false)
  assert.ok(hiddenChartHtml.includes('>表格<'))
  assert.ok(hiddenChartHtml.includes('>摘要<'))
})

test('extractVizItems keeps all follow-up analysis reports attached to the preceding SQL result', () => {
  const sampleResult: SqlResultInfo = {
    columns: ['day', 'orders'],
    rows: [{ day: '2025-01-01', orders: 10 }],
    rowCount: 1,
    executionTime: 5,
  }
  const messages: ChatMessage[] = [
    { id: 'u1', role: 'user', content: '查订单', timestamp: '2025-01-02T00:00:00Z' },
    { id: 'a1', role: 'assistant', content: '', sqlResult: sampleResult, timestamp: '2025-01-02T00:00:01Z' },
    { id: 'a2', role: 'assistant', content: '初次分析', analysisReport: { summary: '初版分析', metrics: [] }, timestamp: '2025-01-02T00:00:02Z' },
    { id: 'u2', role: 'user', content: '再深入分析一下', timestamp: '2025-01-02T00:00:03Z' },
    { id: 'a3', role: 'assistant', content: '追问分析', analysisReport: { summary: '追问补充分析', metrics: [] }, timestamp: '2025-01-02T00:00:04Z' },
    { id: 'a4', role: 'assistant', content: '', sqlResult: sampleResult, timestamp: '2025-01-02T00:00:05Z' },
    { id: 'a5', role: 'assistant', content: '第二次SQL分析', analysisReport: { summary: '第二条查询分析', metrics: [] }, timestamp: '2025-01-02T00:00:06Z' },
  ]

  const items = extractVizItems(messages)
  assert.equal(items.length, 2)
  assert.deepEqual(items[0].analysisReports.map((r) => r.summary), ['初版分析', '追问补充分析'])
  assert.equal(items[0].analysisReport?.summary, '追问补充分析')
  assert.deepEqual(items[1].analysisReports.map((r) => r.summary), ['第二条查询分析'])
})

test('smart-filter date range resolution anchors historical datasets to dateMax and clamps to dateMin', () => {
  const parsed = parseLocalDate('2024-03-15 14:30:00')
  assert.ok(parsed)
  assert.equal(formatLocalDate(parsed), '2024-03-15')

  // Historical database whose latest record is 2024-06-30 while "today" is 2026-12-08.
  const now = new Date(2026, 11, 8)
  const bounds = resolveDateRangeBounds('2024-06-20', '2024-06-30', now)
  assert.equal(formatLocalDate(bounds.anchorEnd), '2024-06-30')

  // 7d anchored to maxDate stays inside real data.
  assert.deepEqual(resolveQuickPickRange('7d', bounds), { start: '2024-06-23', end: '2024-06-30' })
  // 30d clamps start to dateMin so it doesn't stretch before available data.
  assert.deepEqual(resolveQuickPickRange('30d', bounds), { start: '2024-06-20', end: '2024-06-30' })
  // 'all' covers exact min..max span.
  assert.deepEqual(resolveQuickPickRange('all', bounds), { start: '2024-06-20', end: '2024-06-30' })
})

test('buildSmartFilterPrompt emits half-open date upper bounds and escapes single quotes', () => {
  const prompt = buildSmartFilterPrompt(
    '查询订单趋势',
    [
      { type: 'date_range', table: 'orders', column: 'created_at', label: '下单时间', dataType: '' },
      { type: 'enum_select', table: 'orders', column: 'channel', label: '渠道', dataType: '' },
    ],
    {
      0: { dateRange: { start: '2025-01-31', end: '2025-02-28' } },
      1: { enumValue: "O'Connor" },
    },
  )

  // Half-open upper bound includes all of 2025-02-28 on DATETIME/TIMESTAMP columns.
  assert.ok(prompt.includes("orders.created_at >= '2025-01-31' AND orders.created_at < '2025-03-01'"))
  // Single quotes are escaped.
  assert.ok(prompt.includes("orders.channel = 'O''Connor'"))
})

test('parseMysqlEnumOrSet and parseCommentValueMappings accurately parse MySQL definitions and comments', () => {
  const enumDef = parseMysqlEnumOrSet("enum('pending','in,progress','it''s_done')")
  assert.deepEqual(enumDef, { kind: 'enum', values: ['pending', 'in,progress', "it's_done"] })

  const setDef = parseMysqlEnumOrSet("set('read','write','admin')")
  assert.deepEqual(setDef, { kind: 'set', values: ['read', 'write', 'admin'] })

  assert.equal(parseMysqlEnumOrSet('varchar(64)'), null)

  const commentMap = parseCommentValueMappings('类型(0:草稿 1:普通 2:VIP)')
  assert.deepEqual([...commentMap.entries()], [['0', '草稿'], ['1', '普通'], ['2', 'VIP']])

  assert.equal(isMysqlNumericDataType('tinyint'), true)
  assert.equal(isMysqlStringDataType('tinyint'), false)
  assert.equal(isMysqlStringDataType('varchar'), true)
})

test('buildColumnEnumOptions preserves 0 codes, merges dict/comment labels, handles SET, and detects truncation', () => {
  // Numeric status code with 0, dictionary overriding comment, and 0-row documented code appended.
  const built = buildColumnEnumOptions({
    dbValues: ['1', '0'],
    dictEntries: [{ value: '1', label: '已支付(字典)' }],
    commentMappings: new Map([['0', '待支付'], ['1', '已支付'], ['2', '已取消']]),
  })
  assert.equal(built.enumTruncated, false)
  assert.deepEqual(built.enumOptions, [
    { value: '1', label: '已支付(字典)' },
    { value: '0', label: '待支付' },
    { value: '2', label: '已取消' },
  ])

  // ENUM appends zero-row defined values after observed high-frequency values.
  const enumBuilt = buildColumnEnumOptions({
    dbValues: ['paid'],
    schemaEnum: { kind: 'enum', values: ['pending', 'paid', 'refunded'] },
  })
  assert.deepEqual(enumBuilt.distinctValues, ['paid', 'pending', 'refunded'])

  // SET exposes individual members instead of combined strings.
  const setBuilt = buildColumnEnumOptions({
    dbValues: ['a,b'],
    schemaEnum: { kind: 'set', values: ['a', 'b', 'c'] },
  })
  assert.deepEqual(setBuilt.distinctValues, ['a', 'b', 'c'])
  assert.equal(setBuilt.enumTruncated, false)

  // Sentinel row (> limit) marks truncation and trims to limit.
  const truncated = buildColumnEnumOptions({
    dbValues: Array.from({ length: 101 }, (_, i) => `city_${i}`),
    limit: 100,
  })
  assert.equal(truncated.enumTruncated, true)
  assert.equal(truncated.distinctValues.length, 100)
})

test('resolveInitialEnumValue maps label defaults back to stored DB values and drops hallucinated defaults', () => {
  const options = [
    { value: '0', label: '待支付' },
    { value: '1', label: '已支付' },
    { value: 'PAID', label: '已付款' },
  ]
  assert.equal(resolveInitialEnumValue('0', options), '0')
  assert.equal(resolveInitialEnumValue('paid', options), 'PAID')
  assert.equal(resolveInitialEnumValue('已支付', options), '1')
  assert.equal(resolveInitialEnumValue('不存在的状态', options), '')
  assert.equal(resolveInitialEnumValue(undefined, options), '')
})

test('buildSmartFilterPrompt handles numeric 0 enum values with labels and SET columns via FIND_IN_SET', () => {
  const prompt = buildSmartFilterPrompt(
    '按状态查订单',
    [
      {
        type: 'enum_select',
        table: 'orders',
        column: 'status',
        label: '状态',
        dataType: 'tinyint',
        enumOptions: [{ value: '0', label: '待支付' }, { value: '1', label: '已支付' }],
      },
      {
        type: 'enum_select',
        table: 'users',
        column: 'tags',
        label: '标签',
        dataType: 'set',
        enumOptions: [{ value: 'vip' }, { value: 'beta' }],
      },
    ],
    {
      0: { enumValue: '0' },
      1: { enumValue: 'vip' },
    },
  )

  assert.ok(prompt.includes('orders.status = 0（待支付）'))
  assert.ok(prompt.includes("FIND_IN_SET('vip', users.tags) > 0"))
})
