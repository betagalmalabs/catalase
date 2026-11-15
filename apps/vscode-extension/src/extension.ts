// Catalase VS Code extension — thin client over the same ai-backend
// WebSocket API the desktop app uses (packages/ai-backend/main.py). This
// extension does NOT start or bundle ai-backend; the user runs it
// separately (documented in the extension's README), same requirement as
// any other client of that API. Scope for this first pass: chat panel
// (webview, streaming), right-click "Explain Selection" (mirrors the
// desktop app's Monaco context-menu action), and a Settings shortcut.
import * as vscode from 'vscode';
import { CatalaseChatViewProvider } from './chatViewProvider';

export function activate(context: vscode.ExtensionContext) {
  const chatProvider = new CatalaseChatViewProvider(context.extensionUri);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('catalase.chatView', chatProvider)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('catalase.explainSelection', () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        vscode.window.showInformationMessage('Catalase: select some code first.');
        return;
      }
      const selection = editor.selection;
      const code = editor.document.getText(selection);
      const fileName = editor.document.fileName.split(/[\\/]/).pop();
      const startLine = selection.start.line + 1; // VS Code selections are 0-indexed; match the desktop app's 1-indexed file:line convention
      const endLine = selection.end.line + 1;
      const lineRange = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
      const prompt = `Explain this code from \`${fileName}:${lineRange}\`:\n\n\`\`\`\n${code}\n\`\`\``;
      chatProvider.submitPrefilledMessage(prompt);
      vscode.commands.executeCommand('catalase.chatView.focus');
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('catalase.openSettings', () => {
      vscode.commands.executeCommand('workbench.action.openSettings', 'catalase');
    })
  );
}

export function deactivate() {}
