import { useEffect, useRef, useState, Fragment, useCallback } from 'react'
import { ArrowDown } from 'lucide-react'
import type { ChatMessage } from '@/lib/types'
import { MessageBubble } from './MessageBubble'
import { TaskCompleteIndicator } from './TaskCompleteIndicator'
import { useChatStore } from '@/hooks/useChat'
import { findTurnContext } from '@/lib/message-actions'

interface MessageListProps {
  messages: ChatMessage[]
  onOpenSettings?: () => void
}

export function MessageList({ messages, onOpenSettings }: MessageListProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const { isStreaming } = useChatStore()
  const shouldAutoScrollRef = useRef(true)
  const prevLengthRef = useRef(messages.length)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  // Track if user manually scrolled up
  const handleScroll = useCallback(() => {
    const el = containerRef.current
    if (!el) return
    const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    shouldAutoScrollRef.current = isNearBottom
    setShowScrollToBottom(!isNearBottom)
  }, [])

  const scrollToBottom = useCallback(() => {
    shouldAutoScrollRef.current = true
    setShowScrollToBottom(false)
    const el = containerRef.current
    el?.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [])

  useEffect(() => {
    const isNewMessage = messages.length > prevLengthRef.current
    prevLengthRef.current = messages.length

    if (!shouldAutoScrollRef.current && !isNewMessage) return
    if (isNewMessage) shouldAutoScrollRef.current = true

    const el = containerRef.current
    if (!el) return

    // Scroll the list itself: scrollIntoView would also scroll every scrollable ancestor,
    // overflow-hidden ones included, and push the list out of view.
    el.scrollTo({ top: el.scrollHeight, behavior: isStreaming ? 'auto' : 'smooth' })
  }, [messages, isStreaming])

  if (messages.length === 0) {
    return null
  }

  const lastAssistantId = (() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') return messages[i].id
    }
    return null
  })()

  return (
    <div className="relative h-full">
    <div ref={containerRef} onScroll={handleScroll} className="subtle-scrollbar relative h-full overflow-y-auto overflow-x-hidden px-4 py-5 md:px-6 lg:px-[6%] 2xl:px-[12%]">
      <div className="mx-auto max-w-4xl space-y-4 2xl:max-w-5xl">
        {messages.map((message, idx) => {
          const turn = message.role === 'assistant' ? findTurnContext(messages, message.id) : null
          const turnVizIds = turn
            ? turn.turnMessages.filter((m) => m.role === 'assistant' && Boolean(m.sqlResult)).map((m) => m.id)
            : []
          const hasPriorSqlResult = message.role === 'assistant' && Boolean(message.analysisReport)
            ? messages.slice(0, idx + 1).some((m) => m.role === 'assistant' && Boolean(m.sqlResult))
            : false
          return (
            <Fragment key={message.id}>
              <MessageBubble
                message={message}
                isStreaming={isStreaming && message.id === lastAssistantId}
                questionText={turn?.userMessage?.content}
                isLatestTurn={turn?.isLatestTurn ?? true}
                vizMessageIds={turnVizIds.length > 0 ? turnVizIds : undefined}
                showInlineReport={Boolean(message.analysisReport && !hasPriorSqlResult)}
                onOpenSettings={onOpenSettings}
              />
              {message.role === 'assistant' && message.answerDuration != null && (
                <TaskCompleteIndicator
                  duration={message.answerDuration}
                  queryCount={message.answerQueryCount ?? 0}
                  modelName={message.answerModel ?? ''}
                  usage={message.answerUsage}
                />
              )}
            </Fragment>
          )
        })}
      </div>
    </div>
    {showScrollToBottom && (
      <button
        type="button"
        onClick={scrollToBottom}
        className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-ink-secondary shadow-md transition-colors hover:border-primary/30 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary animate-in fade-in slide-in-from-bottom-1 duration-200"
      >
        <ArrowDown className="h-3.5 w-3.5" />
        {isStreaming ? '回到最新内容 · 生成中' : '回到最新内容'}
      </button>
    )}
    </div>
  )
}
