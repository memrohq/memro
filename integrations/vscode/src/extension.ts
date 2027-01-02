// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { randomUUID } from 'node:crypto';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { Backend, EditorHolds, heldFile, locateFile, localBackend, sessionCount } from './coordination.js';
import * as vscode from 'vscode';
import { boardProject, fileContext, messageHolder } from './file-context.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MemoryWebviewProvider } from './webview.js';

// MCP Client singleton
let mcpClient: Client | null = null;
let connecting: Promise<Client> | null = null;
let statusBarItem: vscode.StatusBarItem;
let currentSessionId: string = 'default';
let secrets: vscode.SecretStorage;

const API_KEY_SECRET = 'memro.apiKey';

function resetMcpClient() {
  connecting = null;
  if (mcpClient) {
    mcpClient.close().catch(() => undefined);
    mcpClient = null;
  }
}

/** Thrown when a background task needs the client but no key is stored; it
 * stays quiet instead of prompting. */
class NotSignedIn extends Error {}

/** Asks for an API key and stores it in VS Code's secret storage (the OS keychain). */
async function promptForApiKey(): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    prompt: 'Paste a Memro API key (memro_sk_…). Get one with `npx memro-cli connect` or Dashboard → API keys.',
    password: true,
    ignoreFocusOut: true,
    validateInput: (v) => (v.trim().startsWith('memro_sk_') ? undefined : 'API keys start with memro_sk_'),
  });
  if (key) {
    await secrets.store(API_KEY_SECRET, key.trim());
    resetMcpClient();
  }
  return key?.trim();
}

/** The shared MCP client. Commands the user runs pass interactive=true and may
 * ask for a key; background work (polling, editor events) never prompts. */
async function getMcpClient(interactive = true): Promise<Client> {
  if (mcpClient) return mcpClient;
  if (!(await secrets.get(API_KEY_SECRET))) {
    if (!interactive) throw new NotSignedIn('Not signed in');
    if (!(await promptForApiKey())) {
      vscode.window.showErrorMessage('Memro needs an API key. Run "Memro: Set API Key".');
      throw new Error('Missing API key');
    }
  }
  // Concurrent callers share one connection attempt.
  if (!connecting) {
    connecting = connect().finally(() => { connecting = null; });
  }
  return connecting;
}

async function connect(): Promise<Client> {
  const config = vscode.workspace.getConfiguration('memro');
  const mcpUrl = config.get<string>('mcpUrl') || 'https://mcp.memro.co/mcp';
  currentSessionId = config.get<string>('sessionId') || 'default';
  const apiKey = await secrets.get(API_KEY_SECRET);
  if (!apiKey) throw new Error('Missing API key');

  // The key goes to this URL: only over https, or plain http to this computer.
  const url = new URL(mcpUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local))) {
    throw new Error(`memro.mcpUrl must be https (or http://localhost): ${url.origin}`);
  }
  // The server scopes claims and intents by the session in the URL.
  url.searchParams.set('session_id', currentSessionId);
  // Streamable HTTP with the key in a header: it never appears in a URL or log.
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
  });
  const client = new Client({ name: 'vscode-memro', version: '0.1.0' }, {});
  try {
    await client.connect(transport);
  } catch (e) {
    if (String(e).includes('401')) {
      vscode.window.showErrorMessage('Memro rejected the API key (revoked or wrong server). Run "Memro: Set API Key".');
    }
    throw e;
  }
  mcpClient = client;
  return client;
}

export function activate(context: vscode.ExtensionContext) {
  secrets = context.secrets;
  context.subscriptions.push(
    vscode.commands.registerCommand('memro.localSearch', async () => {
      if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
        void vscode.window.showWarningMessage('Open a trusted local window to search local notes.');
        return;
      }
      const project = await vscode.window.showInputBox({ prompt: 'Local project ID (includes global notes)', ignoreFocusOut: true });
      if (!project?.trim()) return;
      const query = await vscode.window.showInputBox({ prompt: 'Search local memories by keyword' });
      if (!query?.trim()) return;
      const file = join(process.env.MEMRO_HOME || homedir(), '.memro', 'local-memory.sqlite');
      const worker = new Worker(context.asAbsolutePath('resources/local-search.cjs'), {
        workerData: { file, project: project.trim(), query }, env: {}, execArgv: [],
      });
      try {
        const result = await new Promise<{engine:string; results:string[]}>((resolve,reject) => {
          const timer = setTimeout(() => reject(Error('Timeout')), 10000);
          worker.once('message', reply => {
            clearTimeout(timer);
            if (reply.error) reject(Error('Store unavailable'));
            else resolve(reply);
          });
          worker.once('error', error => { clearTimeout(timer); reject(error); });
          worker.once('exit', () => { clearTimeout(timer); reject(Error('Worker exited')); });
        });
        if (!result.results.length) {
          void vscode.window.showInformationMessage('No matching local notes.');
          return;
        }
        const picked = await vscode.window.showQuickPick(result.results.map(content => ({
          label: content.slice(0,120).replace(/\s+/g,' '), content,
        })), {title: 'Local memories · ' + result.engine});
        if (picked) await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({language:'plaintext', content:picked.content}));
      } catch {
        void vscode.window.showWarningMessage('Local search requires a readable Memro SQLite store and a VS Code runtime with node:sqlite. No query was sent online.');
      } finally { void worker.terminate(); }
    }),
    vscode.commands.registerCommand('memro.setApiKey', promptForApiKey),
    vscode.commands.registerCommand('memro.signOut', async () => {
      await secrets.delete(API_KEY_SECRET);
      resetMcpClient();
      vscode.window.showInformationMessage('Memro: API key removed from this machine.');
    }),
  );
  console.log('Memro Extension is now active!');

  // Session Reactivity: Reset client on config change
  const configListener = vscode.workspace.onDidChangeConfiguration(e => {
    if (e.affectsConfiguration('memro')) {
      resetMcpClient();
      console.log('Memro: Config changed, resetting MCP client.');
    }
  });
  context.subscriptions.push(configListener);

  // Setup Status Bar
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBarItem.command = 'memro.memoryExplorer.focus';
  statusBarItem.text = '$(outline-view) Memro';
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  const remember = vscode.commands.registerCommand('memro.remember', async () => {
    let content: string | undefined;
    const editor = vscode.window.activeTextEditor;
    let metadata: any = {};

    // 1. Capture context
    if (editor) {
      const fileName = vscode.workspace.asRelativePath(editor.document.uri);
      const language = editor.document.languageId;
      
      metadata.file_id = fileName;
      metadata.language = language;
      
      // Try to get Git branch if in a workspace
      const gitExtension = vscode.extensions.getExtension('vscode.git')?.exports;
      if (gitExtension) {
        const repo = gitExtension.getAPI(1).repositories[0];
        if (repo) {
          metadata.git_branch = repo.state.HEAD?.name || 'unknown';
        }
      }

      // Try to get function name at cursor (gracefully handle LS delays)
      try {
        const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
          'vscode.executeDocumentSymbolProvider',
          editor.document.uri
        );
        if (symbols) {
          const cursorPosition = editor.selection.active;
          const findFunction = (s: vscode.DocumentSymbol[]): string | undefined => {
            for (const sym of s) {
              if (sym.range.contains(cursorPosition)) {
                if (sym.kind === vscode.SymbolKind.Function || sym.kind === vscode.SymbolKind.Method || sym.kind === vscode.SymbolKind.Class) {
                  return sym.name;
                }
                if (sym.children) return findFunction(sym.children);
              }
            }
          };
          metadata.function_name = findFunction(symbols);
        }
      } catch (symbolError) {
        console.warn('Memro: Could not capture function name (Language Server busy/unavailable)', symbolError);
      }
      
      // Select text or fallback
      if (!editor.selection.isEmpty) {
        content = editor.document.getText(editor.selection);
      }
    }

    if (!content) {
      content = await vscode.window.showInputBox({ 
        prompt: 'What would you like to remember?',
        placeHolder: 'Select text or type here...',
        ignoreFocusOut: true
      });
    }

    if (!content) return;

    try {
      const client = await getMcpClient();
      const res = await client.callTool({
        name: 'remember_with_context',
        arguments: { 
          content: content, 
          context_metadata: metadata,
          type: 'episodic', 
          visibility: 'private',
          session_id: currentSessionId
        }
      });
      
      const resContent = res.content as any[];
      const resText = resContent?.[0]?.text || 'Memory stored successully';
      vscode.window.showInformationMessage(`Memro: ${resText}`);
    } catch (e) {
      vscode.window.showErrorMessage(`Failed to store memory: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const recall = vscode.commands.registerCommand('memro.recall', async () => {
    const query = await vscode.window.showInputBox({ 
      prompt: 'Recall memory for query',
      ignoreFocusOut: true
    });
    if (!query) return;
    try {
      const client = await getMcpClient();
      const res = await client.callTool({ 
        name: 'recall', 
        arguments: { 
          query, 
          limit: 5, 
          session_id: currentSessionId 
        } 
      });
      const resContent = res.content as any[];
      const text = resContent?.[0]?.text ?? '';
      vscode.window.showInformationMessage(text || 'No memories found.');
    } catch (e) {
      vscode.window.showErrorMessage(`Recall failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const getRecent = vscode.commands.registerCommand('memro.getRecent', async () => {
    try {
      const client = await getMcpClient();
      const res = await client.callTool({ name: 'get_recent_memories', arguments: { type: 'procedural', limit: 10 } });
      const resContent = res.content as any[];
      vscode.window.showInformationMessage(resContent?.[0]?.text ?? 'No memories.');
    } catch (e) {
      vscode.window.showErrorMessage(`Get recent failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const deleteMemory = vscode.commands.registerCommand('memro.deleteMemory', async () => {
    const memoryId = await vscode.window.showInputBox({ 
      prompt: 'Memory ID to delete',
      ignoreFocusOut: true
    });
    if (!memoryId) return;
    try {
      const client = await getMcpClient();
      const res = await client.callTool({ name: 'delete_memory', arguments: { memory_id: memoryId } });
      const resContent = res.content as any[];
      vscode.window.showInformationMessage(resContent?.[0]?.text ?? 'Deleted.');
    } catch (e) {
      vscode.window.showErrorMessage(`Delete failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const exportMemories = vscode.commands.registerCommand('memro.exportMemories', async () => {
    try {
      const client = await getMcpClient();
      const res = await client.callTool({ name: 'export_memories', arguments: {} });
      const resContent = res.content as any[];
      vscode.window.showInformationMessage(resContent?.[0]?.text ?? 'Export complete.');
    } catch (e) {
      vscode.window.showErrorMessage(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const queryGraph = vscode.commands.registerCommand('memro.queryGraph', async () => {
    const q = await vscode.window.showInputBox({ 
      prompt: 'Knowledge graph query',
      ignoreFocusOut: true
    });
    if (!q) return;
    try {
      const client = await getMcpClient();
      const res = await client.callTool({ name: 'mee_reason', arguments: { query: q } });
      const resContent = res.content as any[];
      vscode.window.showInformationMessage(resContent?.[0]?.text ?? 'No results.');
    } catch (e) {
      vscode.window.showErrorMessage(`Graph query failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const openFile = vscode.commands.registerCommand('memro.openFile', async (filePath: string) => {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder || typeof filePath !== 'string') return;
    // Paths come from memories, which are untrusted: stay inside the workspace.
    const uri = vscode.Uri.joinPath(workspaceFolder.uri, filePath);
    const root = workspaceFolder.uri.path.replace(/\/+$/, '') + '/';
    if (!uri.path.startsWith(root)) {
      vscode.window.showWarningMessage(`Memro: refusing to open ${filePath}, which is outside the workspace.`);
      return;
    }
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc);
    } catch (e) {
      vscode.window.showErrorMessage('Could not open file: ' + e);
    }
  });

  const claim = vscode.commands.registerCommand('memro.claim', async () => {
    const editor = vscode.window.activeTextEditor;
    const resource = editor ? vscode.workspace.asRelativePath(editor.document.uri) : 'Workspace';
    const intent = await vscode.window.showInputBox({ prompt: `What is your intent for ${resource}?` });
    if (!intent) return;
    try {
      const client = await getMcpClient();
      await client.callTool({ 
        name: 'claim_task', 
        arguments: { 
          resource, 
          intent,
          session_id: currentSessionId
        } 
      });
      vscode.window.showInformationMessage(`Memro: ${resource} claimed in session ${currentSessionId}.`);
    } catch (e) {
      vscode.window.showErrorMessage('Claim failed: ' + e);
    }
  });

  const logIntent = vscode.commands.registerCommand('memro.logIntent', async () => {
    const editor = vscode.window.activeTextEditor;
    const resource = editor ? vscode.workspace.asRelativePath(editor.document.uri) : 'Workspace';
    const intent = await vscode.window.showInputBox({ prompt: 'Declare your intent (e.g. Refactoring auth module)' });
    if (!intent) return;
    try {
      const client = await getMcpClient();
      await client.callTool({ 
        name: 'log_intent', 
        arguments: { 
          resource, 
          intent,
          session_id: currentSessionId
        } 
      });
      vscode.window.showInformationMessage('Memro: Intent logged.');
    } catch (e) {
      vscode.window.showErrorMessage('Failed to log intent: ' + e);
    }
  });

  const release = vscode.commands.registerCommand('memro.release', async () => {
    const editor = vscode.window.activeTextEditor;
    const resource = editor ? vscode.workspace.asRelativePath(editor.document.uri) : 'Workspace';
    try {
      const client = await getMcpClient();
      await client.callTool({ 
        name: 'release_task', 
        arguments: { 
          resource, 
          status: 'completed',
          session_id: currentSessionId
        } 
      });
      vscode.window.showInformationMessage(`Memro: ${resource} released.`);
      void refresh();
    } catch (e) {
      vscode.window.showErrorMessage('Release failed: ' + e);
    }
  });

  const handoff = vscode.commands.registerCommand('memro.handoff', async () => {
    const editor = vscode.window.activeTextEditor;
    const resource = editor ? vscode.workspace.asRelativePath(editor.document.uri) : 'Workspace';
    
    const summary = await vscode.window.showInputBox({ 
      prompt: 'Summarize work done for handover (e.g. Refactored auth but tests need fix)',
      placeHolder: 'Work summary...'
    });
    if (!summary) return;

    const nextAgent = await vscode.window.showInputBox({ 
      prompt: 'Assign to specific agent? (Optional)',
      placeHolder: 'Agent ID or leave empty'
    });

    try {
      const client = await getMcpClient();
      await client.callTool({ 
        name: 'handoff_task', 
        arguments: { 
          resource, 
          summary, 
          next_agent_id: nextAgent || undefined,
          session_id: currentSessionId
        } 
      });
      vscode.window.showInformationMessage(`Memro: ${resource} handed off.`);
      void refresh();
    } catch (e) {
      vscode.window.showErrorMessage('Handoff failed: ' + e);
    }
  });

  // --- Automated Coordination ---
  function updateStatusBar(warning = '', count?: number, reason = '') {
    const local = count !== undefined && !vscode.env.remoteName;
    const summary = local ? count + ' active session' + (count === 1 ? '' : 's') + ' · Open local board' : '';
    statusBarItem.command = local ? 'memro.openLocalBoard' : 'memro.memoryExplorer.focus';
    statusBarItem.text = (warning ? '$(warning) Memro: Held' : '$(outline-view) Memro') +
      (local ? ' · $(organization) ' + count : '');
    statusBarItem.backgroundColor = warning ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    statusBarItem.tooltip = [warning || reason, summary].filter(Boolean).join('\n') || 'Memro';
  }

  const provider = new MemoryWebviewProvider(context.extensionUri, () => getMcpClient(), () => {
    if (!enabled('checkOnOpen') && !enabled('autoClaimOnEdit')) return false;
    void refresh();
    return true;
  });
  const editorSession = 'vscode:' + hostname().replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 40) + '-' + randomUUID().slice(0, 8);
  const enabled = (option: string) => vscode.workspace.isTrusted && vscode.workspace.getConfiguration('memro').get<boolean>(option);
  const rootFor = (uri: vscode.Uri) => uri.scheme === 'file' && vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;

  // Like memro board --web, mint a read-only ticket only on an explicit click.
  // A remote extension host's loopback is not the browser's loopback.
  context.subscriptions.push(vscode.commands.registerCommand('memro.openLocalBoard', async () => {
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
      void vscode.window.showWarningMessage('Open a trusted local window to view the Memro board.');
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const uri = editor?.document.uri;
    const root = uri && rootFor(uri);
    try {
      const target = await localBackend();
      if (!target?.boardUrl) throw Error();
      const project = root && uri ? await boardProject(root, uri.fsPath) : '';
      const link = await target.boardUrl(project);
      if (!vscode.workspace.isTrusted || editor !== vscode.window.activeTextEditor) return;
      if (!await vscode.env.openExternal(vscode.Uri.parse(link))) throw Error();
    } catch {
      // Never display a ticket, coordinator credential or browser error URL.
      void vscode.window.showWarningMessage('Memro: Could not open the local board. Check that the offline coordinator is running.');
    }
  }));

  async function backend(): Promise<Backend> {
    const local = await localBackend();
    if (local) return local;
    const client = await getMcpClient(false);
    return {
      async active() {
        const res = await client.callTool({ name: 'get_active_work', arguments: {} });
        const block = Array.isArray(res.content) && res.content[0];
        if (res.isError || block?.type !== 'text') throw Error('No active work response');
        const data = JSON.parse(block.text);
        if (!Array.isArray(data.claims)) throw Error('Invalid active work response');
        return data.claims;
      },
      async message(to, from, text) {
        const res = await client.callTool({ name: 'log_intent', arguments: {
          holder_session: from, resource: 'inbox/' + to, intent: text, ttl: 7200,
        } });
        if (res.isError) throw Error('Message not confirmed.');
      },
      async recall(resource, project) {
        if (!project) return [];
        const res = await client.callTool({ name: 'recall', arguments: {
          query: resource, project_id: project, limit: 10,
        } });
        const block = Array.isArray(res.content) && res.content[0];
        if (res.isError || block?.type !== 'text') return [];
        return JSON.parse(block.text);
      },
      async claim(file, session) {
        const args = { resource: file.resource, holder_session: session };
        const res = await client.callTool({ name: 'claim_task', arguments: { ...args, intent: 'Editing in VS Code', ttl: 90 } });
        if (res.isError) return;
        return async () => {
          await client.callTool({ name: 'release_task', arguments: { ...args, status: 'completed' } });
        };
      },
    };
  }

  // Only an explicit first-line hover in a trusted workspace starts recall.
  // Render untrusted memories as escaped text without command or HTML support.
  context.subscriptions.push(vscode.languages.registerHoverProvider({ scheme: 'file' }, {
    async provideHover(document, position, token) {
      const allowed = () => !!enabled('fileMemories') && !token.isCancellationRequested &&
        !document.isClosed && vscode.window.activeTextEditor?.document === document;
      if (position.line !== 0 || !allowed()) return;
      const root = rootFor(document.uri);
      if (!root) return;
      const lines = await fileContext(root, document.uri.fsPath, backend, allowed);
      if (!lines.length || !allowed()) return;
      const text = new vscode.MarkdownString();
      text.isTrusted = false;
      text.supportHtml = false;
      text.appendText(['Memro · About this file', ...lines].join('\n\n'));
      return new vscode.Hover(text);
    },
  }));

  let revision = 0;
  let warned = '';
  async function refresh(notify = false) {
    const generation = ++revision;
    const editor = vscode.window.activeTextEditor;
    const uri = editor?.document.uri;
    const root = uri && rootFor(uri);
    const check = enabled('checkOnOpen') || (enabled('autoClaimOnEdit') && editor?.document.isDirty);
    if (!enabled('checkOnOpen') && !enabled('autoClaimOnEdit')) {
      // The Agents tab owns its manual query when automatic checks are off.
      updateStatusBar();
      return;
    }
    try {
      const target = await backend();
      const [claims, file] = await Promise.all([
        target.active(),
        check && root && uri ? locateFile(root, uri.fsPath) : undefined,
      ]);
      if (generation !== revision || editor !== vscode.window.activeTextEditor) return;
      provider.updateActiveWork(claims);
      const count = target.boardUrl ? sessionCount(claims) : undefined;
      const held = file && heldFile(claims, file, editorSession);
      const warning = held?.warning;
      updateStatusBar(warning, count, file ? 'Memro: No overlapping claim' : '');
      if (!warning || !file) warned = '';
      else if (notify && warned !== file.resource + warning) {
        warned = file.resource + warning;
        const to = held?.recipient;
        const actions = to ? ['Message the agent', 'View active work', 'Edit anyway'] : ['View active work', 'Edit anyway'];
        void vscode.window.showWarningMessage(warning, ...actions).then(async action => {
          if (action === 'View active work') void provider.showAgents();
          if (action !== 'Message the agent' || !to) return;
          const allowed = () => vscode.window.activeTextEditor === editor &&
            !!(enabled('checkOnOpen') || enabled('autoClaimOnEdit'));
          if (!allowed()) return;
          const text = await vscode.window.showInputBox({
            prompt: 'Message ' + to + ' about ' + file.resource,
            validateInput: v => !v.trim() || v.trim().length > 2000 ? 'Enter 1 to 2000 characters.' : undefined,
          });
          if (!text) return;
          try {
            const sent = await messageHolder(target, file, editorSession, to, text, allowed);
            if (sent) void vscode.window.showInformationMessage('Memro: Message queued for ' + to + '.');
            else void vscode.window.showWarningMessage('Memro: The file or holder changed. Message not sent.');
          } catch {
            void vscode.window.showErrorMessage('Memro: Message delivery could not be confirmed.');
          }
        });
      }
    } catch {
      if (generation !== revision) return;
      provider.updateActiveWork(undefined);
      updateStatusBar('', undefined, 'Coordination unavailable');
    }
  }

  const holds = new EditorHolds(async path => {
    const root = rootFor(vscode.Uri.file(path));
    if (!root || !enabled('autoClaimOnEdit')) return;
    const location = await locateFile(root, path);
    if (!location || !enabled('autoClaimOnEdit')) return;
    const target = await backend();
    if (!enabled('autoClaimOnEdit')) return;
    const release = await target.claim(location, editorSession);
    if (vscode.window.activeTextEditor?.document.uri.fsPath === path) void refresh(!release);
    return release;
  });
  const finish = (doc: vscode.TextDocument) => {
    if (doc.uri.scheme !== 'file') return;
    const released = holds.finish(doc.uri.fsPath);
    if (released) void released.then(() => refresh());
  };
  // Coalesce typing without waiting for the user to stop. A sustained edit
  // checks at most once per second, even with automatic claiming disabled.
  let editTimer: NodeJS.Timeout | undefined;
  let nextCheck = 0;
  function resetChecks() {
    clearTimeout(editTimer);
    editTimer = undefined;
    nextCheck = 0;
    warned = '';
    updateStatusBar();
  }
  const poller = setInterval(() => {
    if (vscode.window.state.focused && (enabled('checkOnOpen') || enabled('autoClaimOnEdit'))) void refresh();
  }, 10000);
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => { resetChecks(); void refresh(true); }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void refresh(true)),
    vscode.workspace.onDidChangeConfiguration(e => {
      if (!e.affectsConfiguration('memro')) return;
      resetChecks();
      void holds.clear();
      void refresh(true);
    }),
    vscode.workspace.onDidChangeTextDocument(e => {
      if (!e.contentChanges.length || !e.document.isDirty || !rootFor(e.document.uri)) return;
      if (enabled('autoClaimOnEdit')) void holds.edit(e.document.uri.fsPath);
      if (enabled('checkOnOpen') && e.document === vscode.window.activeTextEditor?.document && !editTimer) {
        editTimer = setTimeout(() => {
          editTimer = undefined;
          if (e.document !== vscode.window.activeTextEditor?.document || !enabled('checkOnOpen')) return;
          nextCheck = Date.now() + 1000;
          void refresh(true);
        }, Math.max(100, nextCheck - Date.now()));
      }
    }),
    vscode.workspace.onDidSaveTextDocument(finish),
    vscode.workspace.onDidCloseTextDocument(finish),
    { dispose: () => { ++revision; clearTimeout(editTimer); clearInterval(poller); void holds.clear(); } },
  );
  void refresh(true);

  const memoryExplorer = vscode.window.registerWebviewViewProvider(MemoryWebviewProvider.viewType, provider);

  context.subscriptions.push(remember, recall, getRecent, deleteMemory, exportMemories, queryGraph, openFile, claim, logIntent, release, handoff, memoryExplorer);
}

export function deactivate() {
  resetMcpClient();
}
