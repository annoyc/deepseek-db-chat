import { z } from 'zod'
import type { AnalysisReport } from './types'

export const analysisMetricSchema = z.object({
  name: z.string(),
  value: z.union([z.string(), z.number()]).transform((v) => String(v)),
  unit: z.string().optional(),
  trend: z.enum(['up', 'down', 'stable']).optional(),
  changePercent: z.number().finite().optional(),
  highlight: z.boolean().optional(),
})

export const chartSuggestionSchema = z.object({
  type: z.enum(['bar', 'line', 'pie', 'area', 'table']),
  xAxis: z.string().optional(),
  yAxis: z.string().optional(),
  labelCol: z.string().optional(),
  valueCols: z.array(z.string()).optional(),
  reason: z.string().default(''),
})

export const analysisReportSchema = z.object({
  summary: z.string().min(1),
  metrics: z.array(analysisMetricSchema).default([]),
  chartSuggestion: chartSuggestionSchema.optional(),
  nextQueries: z.array(z.string().min(1)).optional(),
})

/**
 * Validate and normalize an untrusted tool-call payload into an AnalysisReport.
 * Returns null when required fields are missing or malformed.
 */
export function parseAnalysisReport(raw: unknown): AnalysisReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = analysisReportSchema.safeParse(raw)
  if (!parsed.success) return null
  return {
    summary: parsed.data.summary,
    metrics: parsed.data.metrics,
    chartSuggestion: parsed.data.chartSuggestion,
    nextQueries: parsed.data.nextQueries,
  }
}

/**
 * Format structured AnalysisReport claims so hallucination checking covers
 * both narrative prose and metric cards.
 */
export function formatAnalysisReportForCheck(report: AnalysisReport | undefined): string {
  if (!report) return ''
  const lines: string[] = []
  if (report.summary) lines.push(`摘要：${report.summary}`)
  const metrics = Array.isArray(report.metrics) ? report.metrics : []
  if (metrics.length > 0) {
    lines.push('关键指标：')
    for (const m of metrics) {
      const unit = m.unit ? ` ${m.unit}` : ''
      const change = m.changePercent != null
        ? ` (${m.changePercent > 0 ? '+' : ''}${m.changePercent}%)`
        : ''
      lines.push(`- ${m.name}: ${m.value}${unit}${change}`)
    }
  }
  return lines.join('\n')
}
