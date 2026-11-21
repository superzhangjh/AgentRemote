import { showWebDialog } from '@/shared/ui/webDialog';

/**
 * Confirms an interruption before the office issues a stop request. Live turns
 * cannot resume after a stop, so every stop control (single role, inline
 * progress, team inspector and all-stop) routes through this second check.
 */
export function confirmStopExecution(scope: 'role' | 'all', target?: string): Promise<boolean> {
  const message = scope === 'all'
    ? '团队仍在执行。停止全部会中断所有正在运行的工作，之后需要重新发送要求才能继续。确定停止吗？'
    : `「${target?.trim() || '当前 Agent'}」仍在执行。停止会中断本轮工作，之后需要重新发送要求才能继续。确定停止吗？`;
  return showWebDialog(message, true);
}
