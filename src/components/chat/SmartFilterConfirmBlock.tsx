import { useState, useEffect, useRef, useCallback, useMemo } from 'react'
import { SlidersHorizontal, CheckCircle2, Loader2, XCircle, Calendar as CalendarIcon, Send, SkipForward, ChevronsUpDown, Check, PencilLine, RotateCcw } from 'lucide-react'
import { format } from 'date-fns'
import { zhCN } from 'date-fns/locale'
import { cn } from '@/lib/utils'
import { isSubmitKey } from '@/lib/keyboard'
import {
  formatLocalDate,
  normalizeEnumOptions,
  parseLocalDate,
  resolveDateRangeBounds,
  resolveInitialEnumValue,
  resolveQuickPickRange,
} from '@/lib/smart-filter'
import type { FilterEnumOption, SmartFilterConfirmInfo, FilterValue } from '@/lib/types'
import { useChatStore } from '@/hooks/useChat'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Command,
  CommandInput,
  CommandList,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandSeparator,
} from '@/components/ui/command'

interface SmartFilterConfirmBlockProps {
  info: SmartFilterConfirmInfo
  messageId: string
  /** Persisted user-confirmed values so non-pending cards show what was actually submitted. */
  savedValues?: Record<number, FilterValue>
}

export function SmartFilterConfirmBlock({ info, messageId, savedValues }: SmartFilterConfirmBlockProps) {
  const { confirmSmartFilter, cancelSmartFilter, reviseSmartFilter, isStreaming } = useChatStore()
  const [filterValues, setFilterValues] = useState<Record<number, FilterValue>>(() => savedValues ?? {})
  const [feedback, setFeedback] = useState('')
  const feedbackInputRef = useRef<HTMLTextAreaElement>(null)
  const actionSubmittedRef = useRef(false)

  const isLoading = info.status === 'loading'
  const isPending = info.status === 'pending'
  const isConfirmed = info.status === 'confirmed'
  const isDone = info.status === 'done'
  const isCancelled = info.status === 'cancelled'
  const isRevised = info.status === 'revised'

  // Initialize default values when pending, or hydrate savedValues for completed cards.
  useEffect(() => {
    if (!isPending) {
      if (savedValues) setFilterValues(savedValues)
      return
    }
    actionSubmittedRef.current = false
    const defaults: Record<number, FilterValue> = {}
    info.suggestedFilters.forEach((filter, index) => {
      switch (filter.type) {
        case 'date_range': {
          const bounds = resolveDateRangeBounds(filter.dateMin, filter.dateMax)
          defaults[index] = {
            dateRange: resolveQuickPickRange(filter.defaultRange, bounds),
          }
          break
        }
        case 'enum_select': {
          const enumOptions = normalizeEnumOptions(filter)
          defaults[index] = {
            enumValue: resolveInitialEnumValue(filter.defaultValue, enumOptions),
          }
          break
        }
        case 'option_select':
          defaults[index] = { optionValue: filter.defaultValue ?? filter.options?.[0] ?? '' }
          break
        case 'aggregation':
          defaults[index] = { aggregation: filter.defaultValue ?? filter.aggregationOptions?.[0] ?? '' }
          break
      }
    })
    setFilterValues(defaults)
  }, [isPending, info.suggestedFilters, savedValues])

  const displayedValues = !isPending && savedValues ? savedValues : filterValues

  const handleValueChange = useCallback((index: number, value: Partial<FilterValue>) => {
    setFilterValues((prev) => ({
      ...prev,
      [index]: { ...prev[index], ...value },
    }))
  }, [])

  const handleConfirm = useCallback(() => {
    if (isStreaming) return
    if (actionSubmittedRef.current) return
    actionSubmittedRef.current = true
    confirmSmartFilter(messageId, filterValues)
  }, [confirmSmartFilter, messageId, filterValues, isStreaming])

  const handleCancel = useCallback(() => {
    if (isStreaming) return
    if (actionSubmittedRef.current) return
    actionSubmittedRef.current = true
    cancelSmartFilter(messageId)
  }, [cancelSmartFilter, messageId, isStreaming])

  const handleSubmitFeedback = useCallback(() => {
    const text = feedback.trim()
    if (!text || isStreaming) return
    if (actionSubmittedRef.current) return
    actionSubmittedRef.current = true
    reviseSmartFilter(messageId, text)
  }, [reviseSmartFilter, messageId, feedback, isStreaming])

  const handleFeedbackKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isSubmitKey(e)) {
      e.preventDefault()
      handleSubmitFeedback()
    }
  }, [handleSubmitFeedback])

  if (isLoading) {
    return (
      <div className="border border-line rounded-xl overflow-hidden bg-surface animate-in fade-in slide-in-from-bottom-2 duration-300">
        <div className="flex items-center gap-1.5 px-3 py-2 border-b border-line-subtle">
          <Loader2 className="w-3.5 h-3.5 text-amber-500 animate-spin flex-shrink-0" />
          <span className="text-[13px] font-semibold text-ink">查询参数微调</span>
          <span className="text-xs text-ink-faint ml-0.5">分析中...</span>
        </div>
        <div className="px-3 py-2.5 space-y-2">
          <div className="h-6 bg-surface-muted border border-line rounded-lg animate-pulse" />
          <div className="h-6 bg-surface-muted border border-line rounded-lg animate-pulse w-3/4" />
        </div>
      </div>
    )
  }

  if (!info.suggestedFilters.length) return null

  return (
    <div className={cn(
      'border rounded-xl overflow-hidden bg-surface animate-in fade-in slide-in-from-bottom-2 duration-300',
      isCancelled ? 'border-line' : isConfirmed ? 'border-green-300 dark:border-green-700/60' : 'border-line',
    )}>
      {/* Header */}
      <div className={cn(
        'flex items-center gap-1.5 px-3 py-2 border-b',
        isCancelled ? 'border-line-subtle' : isConfirmed ? 'border-green-100 dark:border-green-900/50' : 'border-line-subtle',
      )}>
        {isDone ? (
          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
        ) : isConfirmed ? (
          <Loader2 className="w-3.5 h-3.5 text-primary flex-shrink-0 animate-spin" />
        ) : isRevised ? (
          <RotateCcw className="w-3.5 h-3.5 text-primary flex-shrink-0" />
        ) : isCancelled ? (
          <XCircle className="w-3.5 h-3.5 text-ink-faint flex-shrink-0" />
        ) : (
          <SlidersHorizontal className="w-3.5 h-3.5 text-amber-500 flex-shrink-0" />
        )}
        <span className="text-[13px] font-semibold text-ink">查询参数微调</span>
        {isPending && <span className="text-xs text-ink-faint ml-0.5">等待确认，不会自动跳过</span>}
        {isConfirmed && <span className="text-xs text-primary ml-0.5 font-medium">处理中...</span>}
        {isDone && <span className="sr-only">已确认</span>}
        {isCancelled && <span className="text-xs text-ink-faint ml-0.5">已跳过</span>}
        {isRevised && (
          <span className="text-xs border border-primary/20 bg-primary/10 text-primary px-1.5 py-px rounded-full font-medium ml-0.5">
            已修改
          </span>
        )}
      </div>

      {/* Filter controls */}
      <div className="px-3 py-2.5 space-y-0.5">
        {info.suggestedFilters.map((filter, index) => (
          <FilterControlRow
            key={`${index}-${filter.type}-${filter.table}-${filter.column}`}
            filter={filter}
            index={index}
            value={displayedValues[index]}
            onChange={(value) => handleValueChange(index, value)}
            disabled={!isPending}
          />
        ))}
      </div>

      {/* Revision feedback display */}
      {isRevised && info.revisionFeedback && (
        <div className="px-3 pb-2.5">
          <div className="text-xs text-primary bg-primary/5 border border-primary/15 rounded-lg px-3 py-2">
            <span className="font-medium">修改建议：</span>{info.revisionFeedback}
          </div>
        </div>
      )}

      {/* Actions */}
      {isPending && (
        <div className="border-t border-line-subtle">
          <div className="px-3 pt-2.5 pb-2">
            <div className="relative">
              <textarea
                ref={feedbackInputRef}
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                onKeyDown={handleFeedbackKeyDown}
                placeholder="对筛选不满意？输入修改建议，如：增加按地区筛选、去掉时间范围、改为按周统计..."
                className="w-full text-xs border border-line rounded-lg px-3 py-2 pr-9 resize-none bg-surface-muted/60 text-ink placeholder:text-ink-faint focus:outline-none focus:ring-1 focus:ring-primary/40 focus:border-primary/50 leading-relaxed transition-colors"
                rows={1}
              />
              {feedback.trim() && (
                <button
                  onClick={handleSubmitFeedback}
                  disabled={isStreaming}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-primary hover:bg-primary/10 transition-colors"
                  title="提交修改建议 (Enter)"
                  aria-label="提交修改建议 (Enter)"
                >
                  <Send className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 px-3 py-2 border-t border-line-subtle bg-surface-muted/40">
            {feedback.trim() ? (
              <Button onClick={handleSubmitFeedback} disabled={isStreaming} size="sm" className="h-7 text-xs px-3">
                <RotateCcw className="size-3 mr-1" />
                按建议重新生成
              </Button>
            ) : (
              <Button onClick={handleConfirm} disabled={isStreaming} size="sm" className="h-7 text-xs px-3">
                <Send className="size-3 mr-1" />
                确认筛选
              </Button>
            )}
            <Button onClick={handleCancel} disabled={isStreaming} variant="outline" size="sm" className="h-7 text-xs px-3">
              <SkipForward className="size-3 mr-1" />
              跳过筛选
            </Button>
            {!feedback.trim() && (
              <span className="text-xs text-muted-foreground ml-1">
                {isStreaming ? '请等待当前任务结束后确认' : '可调整参数后确认，或直接跳过'}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ────────────────────────────────────────────────────────────
//  Individual filter control row
// ────────────────────────────────────────────────────────────

const filterTypeLabels: Record<string, string> = {
  date_range: '日期',
  enum_select: '筛选',
  option_select: '选择',
  aggregation: '聚合',
}

interface FilterControlRowProps {
  filter: SmartFilterConfirmInfo['suggestedFilters'][number]
  index: number
  value?: FilterValue
  onChange: (value: Partial<FilterValue>) => void
  disabled: boolean
}

function FilterControlRow({ filter, value, onChange, disabled }: FilterControlRowProps) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] px-1.5 py-0.5 flex-shrink-0 rounded-full bg-secondary text-secondary-foreground font-medium">
        {filterTypeLabels[filter.type] ?? filter.type}
      </span>
      <div className="flex-1 min-w-0">
        {filter.type === 'date_range' && (
          <DateRangeControl
            label={filter.label}
            dateMin={filter.dateMin}
            dateMax={filter.dateMax}
            defaultRange={filter.defaultRange}
            value={value?.dateRange}
            onChange={(dateRange) => onChange({ dateRange })}
            disabled={disabled}
          />
        )}
        {filter.type === 'enum_select' && (
          <FilterCombobox
            label={filter.label}
            options={normalizeEnumOptions(filter)}
            truncated={filter.enumTruncated}
            value={value?.enumValue}
            onChange={(enumValue) => onChange({ enumValue })}
            disabled={disabled}
            allowAll
            placeholder="搜索筛选值..."
          />
        )}
        {filter.type === 'option_select' && (
          <FilterCombobox
            label={filter.label}
            options={filter.options ?? []}
            value={value?.optionValue}
            onChange={(optionValue) => onChange({ optionValue })}
            disabled={disabled}
            placeholder="搜索或输入..."
          />
        )}
        {filter.type === 'aggregation' && (
          <FilterCombobox
            label={filter.label}
            options={filter.aggregationOptions ?? ['按日', '按周', '按月']}
            value={value?.aggregation}
            onChange={(aggregation) => onChange({ aggregation })}
            disabled={disabled}
            placeholder="搜索聚合方式..."
          />
        )}
      </div>
    </div>
  )
}

// ────────────────────────────────────────────────────────────
//  Date range control — dual calendar + quick picks
// ────────────────────────────────────────────────────────────

const quickOptions = [
  { range: '7d', label: '近7天' },
  { range: '30d', label: '近30天' },
  { range: '90d', label: '近90天' },
  { range: '1y', label: '近1年' },
]

interface DateRangeControlProps {
  label: string
  dateMin?: string
  dateMax?: string
  defaultRange?: string
  value?: { start: string; end: string }
  onChange: (value: { start: string; end: string }) => void
  disabled: boolean
}

function DateRangeControl({ label, dateMin, dateMax, value, onChange, disabled }: DateRangeControlProps) {
  const bounds = useMemo(() => resolveDateRangeBounds(dateMin, dateMax), [dateMin, dateMax])
  const [startDate, setStartDate] = useState<Date>(() => parseLocalDate(value?.start) ?? bounds.anchorEnd)
  const [endDate, setEndDate] = useState<Date>(() => parseLocalDate(value?.end) ?? bounds.anchorEnd)
  const [openStart, setOpenStart] = useState(false)
  const [openEnd, setOpenEnd] = useState(false)

  useEffect(() => {
    if (value) {
      const parsedStart = parseLocalDate(value.start)
      const parsedEnd = parseLocalDate(value.end)
      if (parsedStart) setStartDate(parsedStart)
      if (parsedEnd) setEndDate(parsedEnd)
    }
  }, [value?.start, value?.end])

  const handleStartSelect = useCallback(
    (date: Date | undefined) => {
      if (!date) return
      setStartDate(date)
      setOpenStart(false)
      const end = date > endDate ? date : endDate
      setEndDate(end)
      onChange({ start: formatLocalDate(date), end: formatLocalDate(end) })
    },
    [endDate, onChange],
  )

  const handleEndSelect = useCallback(
    (date: Date | undefined) => {
      if (!date) return
      setEndDate(date)
      setOpenEnd(false)
      const start = date < startDate ? date : startDate
      setStartDate(start)
      onChange({ start: formatLocalDate(start), end: formatLocalDate(date) })
    },
    [startDate, onChange],
  )

  const handleQuickPick = useCallback(
    (range: string) => {
      const picked = resolveQuickPickRange(range, bounds)
      const parsedStart = parseLocalDate(picked.start)
      const parsedEnd = parseLocalDate(picked.end)
      if (parsedStart) setStartDate(parsedStart)
      if (parsedEnd) setEndDate(parsedEnd)
      onChange(picked)
    },
    [bounds, onChange],
  )

  const formatDate = useCallback((date: Date) => {
    const now = new Date()
    return date.getFullYear() === now.getFullYear()
      ? format(date, 'M月d日', { locale: zhCN })
      : format(date, 'yyyy年M月d日', { locale: zhCN })
  }, [])
  const formattedStart = useMemo(() => formatDate(startDate), [startDate, formatDate])
  const formattedEnd = useMemo(() => formatDate(endDate), [endDate, formatDate])
  const boundsHint = useMemo(() => {
    if (bounds.minDate && bounds.maxDate) {
      return `数据范围：${formatLocalDate(bounds.minDate)} ~ ${formatLocalDate(bounds.maxDate)}`
    }
    if (bounds.minDate) return `最早数据：${formatLocalDate(bounds.minDate)}`
    if (bounds.maxDate) return `最新数据：${formatLocalDate(bounds.maxDate)}`
    return null
  }, [bounds.minDate, bounds.maxDate])

  return (
    <div className="py-1.5 space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground min-w-[60px]">{label}</span>
        <div className="flex items-center gap-1.5">
          <Popover open={openStart} onOpenChange={setOpenStart}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="xs" className="font-normal text-xs" disabled={disabled}>
                <CalendarIcon className="size-3 mr-1" />
                {formattedStart}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar key={formatLocalDate(startDate)} mode="single" selected={startDate} onSelect={handleStartSelect} defaultMonth={startDate} captionLayout="dropdown" />
            </PopoverContent>
          </Popover>

          <span className="text-xs text-muted-foreground">~</span>

          <Popover open={openEnd} onOpenChange={setOpenEnd}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="xs" className="font-normal text-xs" disabled={disabled}>
                <CalendarIcon className="size-3 mr-1" />
                {formattedEnd}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar key={formatLocalDate(endDate)} mode="single" selected={endDate} onSelect={handleEndSelect} defaultMonth={endDate} captionLayout="dropdown" />
            </PopoverContent>
          </Popover>
        </div>

        {!disabled && (
          <div className="flex items-center gap-1 ml-1">
            {quickOptions.map((opt) => (
              <button
                key={opt.range}
                type="button"
                onClick={() => handleQuickPick(opt.range)}
                className={cn(
                  'text-[11px] px-1.5 py-0.5 rounded-md transition-colors',
                  'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                )}
              >
                {opt.label}
              </button>
            ))}
            {bounds.minDate && bounds.maxDate && (
              <button
                type="button"
                onClick={() => handleQuickPick('all')}
                className={cn(
                  'text-[11px] px-1.5 py-0.5 rounded-md transition-colors',
                  'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                )}
              >
                全部
              </button>
            )}
          </div>
        )}
      </div>
      {boundsHint && (
        <div className="pl-[68px] text-[11px] text-ink-faint">{boundsHint}</div>
      )}
    </div>
  )
}

// ────────────────────────────────────────────────────────────
//  FilterCombobox — searchable dropdown with custom input
// ────────────────────────────────────────────────────────────

interface FilterComboboxProps {
  label: string
  options: Array<string | FilterEnumOption>
  truncated?: boolean
  value?: string
  onChange: (value: string) => void
  disabled: boolean
  allowAll?: boolean
  placeholder?: string
}

function FilterCombobox({ label, options, truncated, value, onChange, disabled, allowAll, placeholder }: FilterComboboxProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')

  const normalizedOptions = useMemo<FilterEnumOption[]>(
    () => options.map((opt) => (typeof opt === 'string' ? { value: opt } : opt)),
    [options],
  )

  const selectedOption = useMemo(
    () => (value ? normalizedOptions.find((opt) => opt.value === value) : undefined),
    [value, normalizedOptions],
  )

  const isCustomValue = Boolean(value && value !== '' && !selectedOption)

  const searchLower = search.trim().toLowerCase()
  const showCustomOption = searchLower !== '' && !normalizedOptions.some(
    (opt) =>
      opt.value.toLowerCase() === searchLower ||
      (opt.label && opt.label.toLowerCase() === searchLower),
  )

  const filteredOptions = useMemo(() => {
    if (!searchLower) return normalizedOptions
    return normalizedOptions.filter(
      (opt) =>
        opt.value.toLowerCase().includes(searchLower) ||
        Boolean(opt.label && opt.label.toLowerCase().includes(searchLower)),
    )
  }, [normalizedOptions, searchLower])

  const displayValue = selectedOption
    ? selectedOption.label && selectedOption.label !== selectedOption.value
      ? `${selectedOption.label} (${selectedOption.value})`
      : selectedOption.value
    : value || (allowAll ? '全部' : placeholder ?? '选择...')

  return (
    <div className="flex items-center gap-2 py-1.5">
      <span className="text-xs font-medium text-muted-foreground min-w-[60px]">{label}</span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="xs"
            disabled={disabled}
            className={cn(
              'font-normal text-xs justify-between gap-1 min-w-[120px] max-w-[240px]',
              !value && allowAll && 'text-muted-foreground',
            )}
          >
            <span className="truncate">{displayValue}</span>
            <ChevronsUpDown className="size-3 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[240px] p-0" align="start">
          <Command shouldFilter={false}>
            <CommandInput
              placeholder={placeholder ?? '搜索或输入...'}
              value={search}
              onValueChange={setSearch}
            />
            <CommandList>
              <CommandEmpty className="py-3 text-center text-xs text-muted-foreground">
                无匹配选项，可直接输入自定义值
              </CommandEmpty>
              <CommandGroup>
                {allowAll && (
                  <CommandItem
                    onSelect={() => { onChange(''); setOpen(false); setSearch('') }}
                  >
                    <Check className={cn('size-3 mr-1.5', !value ? 'opacity-100' : 'opacity-0')} />
                    全部
                  </CommandItem>
                )}
                {filteredOptions.map((opt) => {
                  const hasDistinctLabel = Boolean(opt.label && opt.label !== opt.value)
                  return (
                    <CommandItem
                      key={opt.value}
                      value={opt.value}
                      onSelect={() => { onChange(opt.value); setOpen(false); setSearch('') }}
                    >
                      <Check className={cn('size-3 mr-1.5 flex-shrink-0', value === opt.value ? 'opacity-100' : 'opacity-0')} />
                      <span className="truncate flex-1">{hasDistinctLabel ? opt.label : opt.value}</span>
                      {hasDistinctLabel && (
                        <span className="ml-1.5 flex-shrink-0 font-mono text-[11px] text-ink-faint">
                          {opt.value}
                        </span>
                      )}
                    </CommandItem>
                  )
                })}
              </CommandGroup>
              {showCustomOption && (
                <>
                  <CommandSeparator />
                  <CommandGroup heading="自定义">
                    <CommandItem
                      onSelect={() => { onChange(search.trim()); setOpen(false); setSearch('') }}
                    >
                      <PencilLine className="size-3 mr-1.5 text-primary" />
                      <span className="text-primary">使用: {search.trim()}</span>
                    </CommandItem>
                  </CommandGroup>
                </>
              )}
            </CommandList>
            {truncated && (
              <div className="border-t border-line-subtle px-2.5 py-1.5 text-[11px] text-ink-faint">
                仅展示最常见的 100 项，可直接输入其他值
              </div>
            )}
          </Command>
        </PopoverContent>
      </Popover>
      {isCustomValue && !disabled && (
        <span className="text-[11px] text-primary bg-primary/10 px-1.5 py-0.5 rounded font-medium">
          自定义
        </span>
      )}
    </div>
  )
}
