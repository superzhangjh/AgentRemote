import type { ReactNode, Ref } from 'react';
import { ThreadPrimitive } from '@assistant-ui/react';
import { ArrowDown } from 'lucide-react';

type OfficeAssistantThreadProps<T> = {
  renderMessage: (message: T) => ReactNode;
  viewportRef?: Ref<HTMLDivElement>;
  before?: ReactNode;
  children?: ReactNode;
  composer?: ReactNode;
};

/** Used by AgentOfficeRoute as the assistant-ui workspace; office APIs supply the shared runtime. */
export function OfficeAssistantThread<T>({ renderMessage, viewportRef, before, children, composer }: OfficeAssistantThreadProps<T>) {
  return <ThreadPrimitive.Root className="aui-office-thread" aria-label="AI 协作对话">
    <ThreadPrimitive.Viewport ref={viewportRef} className="aui-office-viewport" aria-label="任务聊天室" autoScroll scrollToBottomOnRunStart={false}>
      <div className="aui-office-transcript">
        {before}
        {/* Real office progress replaces the runtime's synthetic pending message. */}
        <ThreadPrimitive.Messages>{({ message }) => message.metadata.custom.officeMessage === undefined ? null : renderMessage(message.metadata.custom.officeMessage as T)}</ThreadPrimitive.Messages>
        <div className="aui-office-business-cards">{children}</div>
      </div>
      <ThreadPrimitive.ViewportFooter className="aui-office-footer">
        <div className="aui-office-footer-inner">
          <ThreadPrimitive.ScrollToBottom className="aui-office-latest" aria-label="查看最新消息" behavior="smooth"><ArrowDown size={16} /><span>最新消息</span></ThreadPrimitive.ScrollToBottom>
          {composer}
          {composer && <p className="aui-office-composer-hint">Agent 在所选项目中工作 · 重要操作会请求确认</p>}
        </div>
      </ThreadPrimitive.ViewportFooter>
    </ThreadPrimitive.Viewport>
  </ThreadPrimitive.Root>;
}
