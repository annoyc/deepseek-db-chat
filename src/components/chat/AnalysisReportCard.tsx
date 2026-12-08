import { memo } from 'react'
import { TrendingUp, TrendingDown, Minus, Lightbulb } from 'lucide-react'
import type { AnalysisReport, AnalysisMetric } from '@/lib/types'
import { cn } from '@/lib/utils'

interface AnalysisReportCardProps {
  report: AnalysisReport
  /** Show chartSuggestion.reason when the report is rendered without a linked chart header. */
  showChartReason?: boolean
  onQueryClick?: (query: string) => void
}

function TrendIcon({ trend }: { trend?: 'up' | 'down' | 'stable' }) {
  if (trend === 'up') return <TrendingUp className="w-3 h-3 text-emerald-500" />
  if (trend === 'down') return <TrendingDown className="w-3 h-3 text-red-500" />
  if (trend === 'stable') return <Minus className="w-3 h-3 text-ink-faint" />
  return null
}

function MetricItem({ metric }: { metric: AnalysisMetric }) {
  const trendColor = metric.trend === 'up'
    ? 'text-emerald-600 dark:text-emerald-400'
    : metric.trend === 'down'
      ? 'text-red-600 dark:text-red-400'
      : 'text-ink-muted'

  const hasTrend = metric.trend || metric.changePercent != null

  return (
    <div
      className={cn(
        'rounded-lg border px-2.5 py-2 flex items-center gap-2',
        metric.highlight
          ? 'border-primary/35 bg-primary/5'
          : 'border-line bg-surface',
      )}
    >
      <div className="flex-1 min-w-0">
        <span className={cn('text-[11px] font-medium truncate block', metric.highlight ? 'text-primary' : 'text-ink-muted')}>
          {metric.name}
        </span>
        <div className="flex items-baseline gap-1">
          <span className="text-sm font-semibold text-ink tracking-tight">{metric.value}</span>
          {metric.unit && <span className="text-[11px] text-ink-faint">{metric.unit}</span>}
        </div>
      </div>
      {hasTrend && (
        <div className={`flex flex-col items-center flex-shrink-0 ${trendColor}`}>
          <TrendIcon trend={metric.trend} />
          {metric.changePercent != null && (
            <span className="text-[11px] font-medium leading-tight">
              {metric.changePercent > 0 ? '+' : ''}{metric.changePercent.toFixed(1)}%
            </span>
          )}
        </div>
      )}
    </div>
  )
}

export const AnalysisReportCard = memo(function AnalysisReportCard({
  report,
  showChartReason = false,
  onQueryClick,
}: AnalysisReportCardProps) {
  const metrics = Array.isArray(report.metrics) ? report.metrics : []
  const nextQueries = Array.isArray(report.nextQueries) ? report.nextQueries : []

  const gridCols = metrics.length <= 2
    ? 'grid-cols-2'
    : metrics.length <= 3
      ? 'grid-cols-3'
      : 'grid-cols-2 sm:grid-cols-4'

  const chartReason = showChartReason ? report.chartSuggestion?.reason?.trim() : ''

  return (
    <div className="rounded-xl border border-line bg-gradient-to-b from-surface-muted/80 to-surface overflow-hidden animate-in fade-in slide-in-from-bottom-3 duration-400">
      {/* Summary */}
      <div className="px-3 pt-2.5 pb-1.5">
        <p className="mb-1 text-xs text-amber-700 dark:text-amber-400">AI 分析 · 请结合查询结果核对</p>
        <p className="text-xs text-ink-secondary font-medium leading-relaxed">{report.summary}</p>
        {chartReason && (
          <p className="mt-1 text-[11px] text-ink-faint leading-relaxed">视图建议：{chartReason}</p>
        )}
      </div>

      {/* Metric Cards */}
      {metrics.length > 0 && (
        <div className={`grid ${gridCols} gap-2 px-3 pb-2`}>
          {metrics.map((m, i) => (
            <MetricItem key={`${m.name}-${i}`} metric={m} />
          ))}
        </div>
      )}

      {/* Next Queries */}
      {nextQueries.length > 0 && onQueryClick && (
        <div className="border-t border-line-subtle px-3 py-2">
          <div className="flex items-start gap-2 text-xs">
            <Lightbulb className="w-3.5 h-3.5 text-amber-500 mt-0.5 flex-shrink-0" />
            <div className="flex flex-wrap gap-1.5">
              {nextQueries.map((q, i) => (
                <button
                  key={i}
                  onClick={() => onQueryClick(q)}
                  title="填入输入框，可修改后发送"
                  aria-label="填入输入框，可修改后发送"
                  className="inline-block px-2 py-0.5 rounded-full bg-surface-muted text-ink-secondary text-xs hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})
