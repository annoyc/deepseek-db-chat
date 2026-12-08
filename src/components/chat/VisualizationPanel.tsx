import { createContext, useContext, useMemo, useState, useEffect, useRef } from 'react'
import { PanelRightClose, Database, Code2, Table2, ChevronDown, ChevronRight, TerminalSquare, Sparkles } from 'lucide-react'
import type { ChatMessage, SqlResultInfo, AnalysisReport } from '@/lib/types'
import { ResultTable } from './ResultTable'
import { ResultChart, analyzeChartData, type ChartHint, type ChartType } from './ResultChart'
import { isKpiResult } from './MetricCards'
import { AnalysisReportCard } from './AnalysisReportCard'
import { useChatStore } from '@/hooks/useChat'
import { CopyButton } from '@/components/ui/copy-button'
import { cn } from '@/lib/utils'

interface VisualizationPanelProps {
  messages: ChatMessage[]
  onCollapse: () => void
  /** Ask the panel to open and scroll to one message's result. */
  focusRequest?: { id: string; nonce: number } | null
  onFocusHandled?: () => void
}

export interface VizItem {
  id: string
  sql: string
  result: SqlResultInfo
  intentSummary?: string
  /** All analysis reports tied to this query result (in chronological order). */
  analysisReports: AnalysisReport[]
  /** Latest analysis report for convenience (drives chart suggestion upgrade). */
  analysisReport?: AnalysisReport
  timestamp: string
}

export function extractVizItems(messages: ChatMessage[]): VizItem[] {
  const items: VizItem[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role !== 'assistant' || !msg.sqlResult) continue

    const reports: AnalysisReport[] = []
    if (msg.analysisReport) {
      reports.push(msg.analysisReport)
    }
    for (let j = i + 1; j < messages.length; j++) {
      if (messages[j].role === 'assistant' && messages[j].sqlResult) break
      if (messages[j].role === 'assistant' && messages[j].analysisReport) {
        reports.push(messages[j].analysisReport!)
      }
    }

    items.push({
      id: msg.id,
      sql: msg.sqlResult.executedSql ?? msg.sqlConfirm?.sql ?? '',
      result: msg.sqlResult,
      intentSummary: msg.sqlConfirm?.intent_summary,
      analysisReports: reports,
      analysisReport: reports.length > 0 ? reports[reports.length - 1] : undefined,
      timestamp: msg.timestamp,
    })
  }
  return items
}

export interface VizPanelControls {
  isOpen: boolean
  activeMessageId: string | null
  focus: (messageId: string) => void
  close: () => void
}

/** Coordinates the data panel's open state and focused query result. Null when no panel is available. */
export const VizPanelContext = createContext<VizPanelControls | null>(null)

export function useVizPanel() {
  return useContext(VizPanelContext)
}

export function useVizFocus() {
  return useContext(VizPanelContext)?.focus ?? null
}

export function VisualizationPanel({ messages, onCollapse, focusRequest, onFocusHandled }: VisualizationPanelProps) {
  const items = useMemo(() => extractVizItems(messages), [messages])
  const { draftMessage } = useChatStore()
  // Scrolled directly rather than with scrollIntoView, which also scrolls overflow-hidden ancestors.
  const scrollRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const prevLenRef = useRef(items.length)
  // Only the newest result is open by default; these record what the user toggled by hand.
  const [expandedOverrides, setExpandedOverrides] = useState<Record<string, boolean>>({})
  const [highlightId, setHighlightId] = useState<string | null>(null)

  useEffect(() => {
    if (items.length > prevLenRef.current) {
      const container = scrollRef.current
      container?.scrollTo({ top: container.scrollHeight, behavior: 'smooth' })
    }
    prevLenRef.current = items.length
  }, [items.length])

  useEffect(() => {
    if (!focusRequest) return
    const { id } = focusRequest
    onFocusHandled?.()
    setExpandedOverrides((prev) => ({ ...prev, [id]: true }))
    setHighlightId(id)
    const frame = requestAnimationFrame(() => {
      const container = scrollRef.current
      const target = itemRefs.current.get(id)
      if (!container || !target) return
      const offset = target.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop
      container.scrollTo({ top: offset, behavior: 'smooth' })
    })
    const timer = setTimeout(() => setHighlightId((current) => (current === id ? null : current)), 1800)
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
    // onFocusHandled clears the request; the highlight timer must outlive that re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.nonce])

  if (items.length === 0) {
    return (
      <div className="h-full flex flex-col border-l border-line bg-surface">
        <Header onCollapse={onCollapse} count={0} />
        <div className="flex-1 flex items-center justify-center text-sm text-ink-faint">
          <div className="text-center space-y-2">
            <Database className="w-8 h-8 mx-auto text-ink-faint" />
            <p>暂无查询结果</p>
            <p className="text-xs text-ink-faint">SQL 执行后结果将在此展示</p>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col border-l border-line bg-surface">
      <Header onCollapse={onCollapse} count={items.length} />
      <div ref={scrollRef} className="subtle-scrollbar relative flex-1 overflow-y-auto">
        <div className="space-y-0">
          {items.map((item, idx) => {
            const isLast = idx === items.length - 1
            return (
              <VizItemCard
                key={item.id}
                item={item}
                index={idx + 1}
                isLast={isLast}
                expanded={expandedOverrides[item.id] ?? isLast}
                highlighted={highlightId === item.id}
                onToggle={(next) => setExpandedOverrides((prev) => ({ ...prev, [item.id]: next }))}
                onQueryClick={draftMessage}
                containerRef={(el) => {
                  if (el) itemRefs.current.set(item.id, el)
                  else itemRefs.current.delete(item.id)
                }}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}

function SectionTitle({ icon: Icon, title }: { icon: typeof TerminalSquare; title: string }) {
  return (
    <div className="flex items-center gap-1.5 mb-2">
      <Icon className="w-3.5 h-3.5 text-ink-faint" />
      <span className="text-[11px] font-semibold text-ink-muted uppercase tracking-wide">{title}</span>
    </div>
  )
}

interface VizItemCardProps {
  item: VizItem
  index: number
  isLast: boolean
  expanded: boolean
  highlighted: boolean
  onToggle: (expanded: boolean) => void
  onQueryClick: (q: string) => void
  containerRef: (el: HTMLDivElement | null) => void
}

function VizItemCard({ item, index, isLast, expanded, highlighted, onToggle, onQueryClick, containerRef }: VizItemCardProps) {
  const [showSql, setShowSql] = useState(false)
  const [showTable, setShowTable] = useState(true)

  const latestSuggestion = useMemo(() => {
    for (let i = item.analysisReports.length - 1; i >= 0; i--) {
      const s = item.analysisReports[i].chartSuggestion
      if (s) return s
    }
    return undefined
  }, [item.analysisReports])

  const chartHint = useMemo<ChartHint | undefined>(() => {
    const aiColHint = item.result.chartColumnHint
    if (!latestSuggestion && !aiColHint) return undefined
    return {
      xAxis: latestSuggestion?.xAxis,
      yAxis: latestSuggestion?.yAxis,
      labelCol: latestSuggestion?.labelCol ?? aiColHint?.labelCol,
      valueCols: latestSuggestion?.valueCols ?? aiColHint?.valueCols,
    }
  }, [latestSuggestion, item.result.chartColumnHint])

  const isKpi = useMemo(() => isKpiResult(item.result), [item.result])

  const sqlAnalysis = useMemo(() => {
    if (isKpi) return null
    return analyzeChartData(item.result.columns, item.result.rows, chartHint)
  }, [isKpi, item.result.columns, item.result.rows, chartHint])

  const prefersTableOnly = latestSuggestion?.type === 'table'
  const showPrimaryChart = Boolean(sqlAnalysis && !prefersTableOnly)
  const suggestedChartType: ChartType | undefined =
    latestSuggestion && latestSuggestion.type !== 'table'
      ? latestSuggestion.type
      : undefined
  const chartReason = showPrimaryChart ? latestSuggestion?.reason?.trim() : ''

  return (
    <div
      ref={containerRef}
      className={cn(
        'px-4 py-3 transition-colors duration-700 animate-in fade-in slide-in-from-right-3',
        !isLast && 'border-b border-line-subtle',
        highlighted && 'bg-primary/5',
      )}
    >
      <button
        type="button"
        onClick={() => onToggle(!expanded)}
        aria-expanded={expanded}
        className={cn(
          'flex w-full items-start gap-1.5 rounded-lg border px-3 py-1.5 text-left text-xs leading-relaxed transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary',
          expanded ? 'border-primary/15 bg-primary/5 text-ink-secondary' : 'border-line bg-surface-muted/70 text-ink-muted hover:border-primary/20 hover:bg-primary/5',
          highlighted && 'ring-2 ring-primary/40',
        )}
      >
        {expanded
          ? <ChevronDown className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-primary" />
          : <ChevronRight className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-ink-faint" />}
        <span className="min-w-0 flex-1">
          <span className="font-medium text-primary">查询 #{index}：</span>
          {item.intentSummary || '查询结果'}
        </span>
        <span className="flex-shrink-0 text-ink-faint">{item.result.rowCount} 行</span>
      </button>

      {expanded && (
        <div className="mt-3">
          {/* ── Section 1: SQL 执行 ── */}
          <SectionTitle icon={TerminalSquare} title="SQL 执行结果" />

          {showPrimaryChart && (
            <div className="rounded-lg border border-line-subtle bg-surface-muted/60 p-2 mb-2">
              <ResultChart
                result={item.result}
                defaultChartType={suggestedChartType}
                chartHint={chartHint}
              />
              {chartReason && (
                <p className="mt-1.5 px-1 text-[11px] text-ink-faint leading-relaxed">
                  推荐理由：{chartReason}
                </p>
              )}
            </div>
          )}

          <div className="flex items-center gap-3">
            <button
              onClick={() => setShowSql(!showSql)}
              aria-expanded={showSql}
              className="flex items-center gap-1 text-xs text-ink-faint hover:text-ink-secondary transition-colors"
            >
              {showSql ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <Code2 className="w-3 h-3" />
              <span>SQL</span>
            </button>
            <button
              onClick={() => setShowTable(!showTable)}
              aria-expanded={showTable}
              className="flex items-center gap-1 text-xs text-ink-faint hover:text-ink-secondary transition-colors"
            >
              {showTable ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              <Table2 className="w-3 h-3" />
              <span>数据表</span>
            </button>
          </div>

          {showSql && item.sql && (
            <div className="relative mt-2">
              <pre className="text-xs font-mono text-ink-secondary bg-surface-muted border border-line-subtle rounded-lg px-2.5 py-2 pr-9 overflow-x-auto whitespace-pre-wrap max-h-32 overflow-y-auto leading-relaxed">
                {item.sql}
              </pre>
              <CopyButton text={item.sql} label="复制 SQL" className="absolute right-1.5 top-1.5 hover:bg-surface-hover" />
            </div>
          )}

          {showTable && (
            <div className="mt-2 border border-line-subtle rounded-lg overflow-hidden">
              <ResultTable result={item.result} hideChartTab={showPrimaryChart} />
            </div>
          )}

          {/* ── Section 2: 分析总结 ── */}
          {item.analysisReports.length > 0 && (
            <>
              <div className="border-t border-line my-3" />
              <SectionTitle icon={Sparkles} title="分析总结" />
              <div className="space-y-2.5">
                {item.analysisReports.map((report, rIdx) => (
                  <AnalysisReportCard
                    key={`${item.id}-report-${rIdx}`}
                    report={report}
                    showChartReason={!showPrimaryChart}
                    onQueryClick={onQueryClick}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

function Header({ onCollapse, count }: { onCollapse: () => void; count: number }) {
  return (
    <div className="flex items-center justify-between px-4 py-2.5 border-b border-line bg-surface flex-shrink-0">
      <div className="flex items-center gap-2">
        <span className="text-sm font-semibold text-ink">数据面板</span>
        {count > 0 && (
          <span className="text-xs bg-surface-muted text-ink-muted px-1.5 py-0.5 rounded-full">{count}</span>
        )}
      </div>
      <button
        onClick={onCollapse}
        className="p-1.5 text-ink-faint hover:text-ink-secondary hover:bg-surface-hover rounded-lg transition-colors"
        title="收起面板"
        aria-label="收起数据面板"
      >
        <PanelRightClose className="w-4 h-4" />
      </button>
    </div>
  )
}
