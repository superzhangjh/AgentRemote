import { registerNativeBackHandler } from '@/shared/utils';

/** Used by legacy chat, sidebar and settings actions for touch friendly web prompts. */
export function showWebDialog(message: string, confirm = false): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'agentremote-web-dialog';
    const body = document.createElement('p');
    body.textContent = message;
    dialog.append(body);
    const actions = document.createElement('div');
    actions.className = 'agentremote-web-dialog-actions';
    let accepted = false;
    if (confirm) {
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = '取消';
      cancel.addEventListener('click', () => dialog.close());
      actions.append(cancel);
    }
    const accept = document.createElement('button');
    accept.type = 'button';
    accept.textContent = confirm ? '确认' : '知道了';
    accept.className = 'agentremote-web-dialog-primary';
    accept.addEventListener('click', () => { accepted = true; dialog.close(); });
    actions.append(accept);
    dialog.append(actions);
    const unregisterBack = registerNativeBackHandler(() => { dialog.close(); return true; }, 4);
    dialog.addEventListener('close', () => { unregisterBack(); dialog.remove(); resolve(accepted); }, { once: true });
    document.body.append(dialog);
    dialog.showModal();
  });
}
