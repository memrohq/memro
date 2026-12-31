// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
(() => {
  const id = 'co.memro.memory';
  const commands = acode.require('commands');
  let session, dialog, timer;
  const pending = new Set();
  /* shared */
  const tools = memoryTools();
  const server = '__SERVER__';
  const prefix = id + '.v2.';
  const encode = text => btoa(Array.from(new TextEncoder().encode(text), b => String.fromCharCode(b)).join(''));
  const storeKey = project => prefix + 'notes.' + project;
  const linked = project => localStorage.getItem(prefix + 'terminal.' + project) === '1';
  const readNotes = project => JSON.parse(localStorage.getItem(storeKey(project)) || '[]');
  function localRequest(project, action, args) {
    if (linked(project)) return terminalRequest(project, action, args);
    const notes = readNotes(project);
    if (action === 'recall') return { results: tools.search(notes, args.query) };
    const item = tools.note(args.content);
    if (notes.some(n => tools.normalize(n.content) === tools.normalize(item.content))) return { duplicate: true };
    localStorage.setItem(storeKey(project), JSON.stringify([...notes, item]));
    return { saved: true };
  }
  async function alpine(command, step = 'Access notes') {
    const executor = globalThis.Executor;
    if (!executor?.execute || (globalThis.Terminal?.isInstalled && !await Terminal.isInstalled()))
      throw Error('Open Acode Terminal and finish Alpine setup first.');
    try { return await executor.execute("sh -c '" + command + "'", true); }
    catch (err) {
      const reason = step === 'Access notes' ? 'Check terminal storage.' :
        String(err?.message || err).replace(/[A-Za-z0-9+/=]{48,}/g, '[data]').slice(0, 180);
      throw Error(step + ': ' + reason);
    }
  }
  async function terminalRequest(project, action, args) {
    if (!tools.valid(project) || !['import', 'remember', 'recall'].includes(action)) throw Error('Invalid local request.');
    const data = encode(JSON.stringify(args));
    const out = await alpine('node "$HOME/.memro/acode/memory.cjs" ' + project + ' ' + action + ' ' + data);
    return JSON.parse(out.trim());
  }
  async function enableTerminal(project) {
    if (!tools.valid(project)) throw Error('Invalid project.');
    // Only a fixed, bundled helper is installed. Notes are never interpolated as shell syntax.
    await alpine('node -v', 'Node.js required (apk add nodejs)');
    const tmp = 'helper-' + crypto.randomUUID() + '.tmp';
    const cd = 'cd "$HOME/.memro/acode" || exit 1; ';
    await alpine('umask 077; mkdir -p "$HOME/.memro/acode"', 'Create storage');
    const data = encode(server);
    for (let i = 0; i < data.length; i += 3000) {
      await alpine(cd + 'echo ' + data.slice(i, i + 3000) + ' | base64 -d >> ' + tmp, 'Write helper');
    }
    await alpine(cd + 'node --check --input-type=commonjs < ' + tmp + ' && mv ' + tmp + ' memory.cjs', 'Install helper');
    const notes = readNotes(project);
    for (const item of notes) await terminalRequest(project, 'import', item);
    await terminalRequest(project, 'recall', { query: '' });
    localStorage.setItem(prefix + 'terminal.' + project, '1');
    localStorage.removeItem(storeKey(project));
  }


  // Match repoIdentity in cli/src/hook.js. A pinned .memro/project takes precedence.
  async function projectId(input) {
    if (/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(input)) return input;
    const repo = input.replace(/^https?:\/\//i, '').replace(/^git@([^:]+):/, '$1/')
      .replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
    if (!/^[\w.-]+(?:\/[\w.-]+){2,}$/.test(repo)) throw Error('Enter host/owner/repo or a project ID.');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(repo));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }

  // Use the active editor, never a DOM selection (which might be in our dialog).
  // Current Acode uses CodeMirror. Older releases expose Ace's getSelectedText.
  function editorContext() {
    const manager = globalThis.editorManager;
    const name = manager?.activeFile?.filename;
    if (typeof name !== 'string') return;
    const filename = name.split(/[\\/]/).pop();
    if (!filename?.trim() || filename.length > 500 || /[\x00-\x1f\x7f]/.test(filename)) return;
    const view = manager.editor;
    const range = view?.state?.selection?.main;
    let selection = '';
    if (range && range.to > range.from) {
      // Do not copy a whole selected document into a note or silently truncate it.
      if (range.to - range.from > 4000) return { filename, tooLong: true };
      selection = view.state.doc.sliceString(range.from, range.to);
    } else if (!range && typeof view?.getSelectedText === 'function') {
      selection = view.getSelectedText();
    }
    return { filename, selection, tooLong: selection?.length > 4000 };
  }

  function mentionsFile(text, filename) {
    const value = tools.normalize(text);
    const name = tools.normalize(filename);
    const part = /[\p{L}\p{M}\p{N}_.-]/u;
    for (let at = value.indexOf(name); at !== -1; at = value.indexOf(name, at + 1)) {
      const end = at + name.length;
      if (at && part.test(value[at - 1])) continue;
      if (value[end] === '.' && !part.test(value[end + 1] || '')) return true;
      if (!part.test(value[end] || '')) return true;
    }
    return false;
  }

  function request(path, body) {
    const token = {};
    const http = globalThis.cordova?.plugin?.http;
    if (!http?.sendRequest) throw Error('Native HTTP unavailable. Update Acode and retry.');
    const options = {
      method: body ? 'post' : 'get', timeout: 12, followRedirect: false,
      headers: { Authorization: 'Bearer ' + session.key },
      ...(body ? { serializer: 'json', data: body } : {})
    };
    return new Promise((resolve, reject) => {
      const failed = ({ status }) => reject(Error(status === 401 ? 'Check your Memro key.' :
        status > 0 ? 'Memro returned HTTP ' + status : 'Could not reach Memro. Check your connection.'));
      pending.add(token);
      token.id = http.sendRequest('https://api.memro.co' + path, options, response => {
        if (response.status < 200 || response.status >= 300) return failed(response);
        try { resolve(path === '/coordination/intent' ? null : JSON.parse(response.data)); }
        catch { reject(Error('Invalid Memro response.')); }
      }, failed);
    }).finally(() => { pending.delete(token); });
  }

  function close() {
    clearTimeout(timer);
    for (const token of pending) {
      if (token.id != null) globalThis.cordova.plugin.http.abort?.(token.id, () => {}, () => {});
    }
    pending.clear();
    dialog?.remove();
    dialog = null;
  }

  function open(cloud = false) {
    close();
    const panel = dialog = document.createElement('dialog');
    panel.style.cssText = 'width:min(90vw,440px);max-height:80vh;overflow:auto;border:1px solid #535963;border-radius:16px;background:#171b22;color:#f3f5f7;padding:18px;font:15px/1.5 system-ui;margin:auto';
    document.body.append(panel);
    panel.oncancel = close;
    function element(tag, text, parent = panel) {
      const node = document.createElement(tag);
      node.textContent = text;
      node.style.cssText = 'margin:5px 0;white-space:pre-wrap;overflow-wrap:anywhere;color:inherit';
      parent.append(node);
      return node;
    }
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    let busy = false;
    function button(label, fn, parent = panel) {
      const btn = element('button', label, parent);
      btn.style.cssText += ';background:#303c4c;border:0;border-radius:8px;padding:10px;margin-right:6px;min-height:44px';
      btn.onclick = async () => {
        if (busy) return;
        busy = true;
        status.textContent = 'Working…';
        try {
          const message = await fn();
          if (message !== null) status.textContent = message || '';
        } catch (e) {
          status.textContent = e instanceof TypeError ? 'Connection failed. Check your network and try again.' : e.message;
        } finally { busy = false; }
      };
      return btn;
    }
    function field(label, type = 'text', parent = panel) {
      const input = element(type === 'textarea' ? 'textarea' : 'input', '', element('label', label, parent));
      if (type !== 'textarea') input.type = type;
      input.parentElement && (input.parentElement.style.display = 'block');
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.style.cssText += ';display:block;box-sizing:border-box;width:100%;padding:10px;background:#101318;border:1px solid #596475;border-radius:8px;font-size:16px';
      return input;
    }
    const exit = button('Close');
    exit.onclick = close;
    element('h2', 'Memro');
    panel.showModal();
    if (!session && !cloud) {
      element('p', 'On this phone. No account required.');
      const name = field('Local project');
      name.value = localStorage.getItem(prefix + 'last') || 'personal';
      button('Open local memory', () => {
        const project = name.value.trim().toLowerCase();
        if (!tools.valid(project)) throw Error('Use 1-48 letters or digits, hyphens or underscores. Start with a letter or digit.');
        localStorage.setItem(prefix + 'last', project);
        session = { local: true, project, name: project };
        open();
      });
      button('Use Memro Cloud', () => open(true));
      panel.append(status);
      return;
    }
    if (!session) {
      button('Back to local', () => open());
      element('p', 'Use a dedicated key from app.memro.co. It stays in memory until disconnect or reload.');
      const key = field('Memro API key', 'password');
      const repo = field('host/owner/repo or .memro/project ID');
      repo.placeholder = 'github.com/owner/repo';
      const pinned = field('Use the literal value from .memro/project', 'checkbox');
      button('Connect to Cloud', async () => {
        if (!key.value.trim()) throw Error('Enter your API key.');
        const name = repo.value.trim();
        if (!name) throw Error('Enter a repository or a project ID.');
        const project = pinned.checked ? name : await projectId(name);
        if (dialog !== panel) return;
        session = { key: key.value.trim(), name, project };
        key.value = '';
        open();
      });
      panel.append(status);
      return;
    }
    const { name, project, local } = session;
    if (local) {
      const shared = linked(project);
      element('p', shared ? 'On this phone / Acode Terminal' : 'On this phone / Acode storage');
      if (shared) {
        element('p', 'Run in your project folder. Agents receive recent notes and instructions to save decisions automatically.');
        for (const agent of ['claude', 'opencode']) {
          const command = 'node ~/.memro/acode/memory.cjs ' + project + ' ' + agent;
          button('Copy ' + agent + ' command', async () => {
            await navigator.clipboard.writeText(command);
            return 'Paste in Acode Terminal to start ' + agent + ' with Memro.';
          });
        }
      } else {
        element('p', 'Link local agents with Node.js in Acode Terminal. Your model may receive recent notes.');
        button('Share with terminal agents', async () => {
          exit.disabled = true;
          panel.oncancel = e => e.preventDefault();
          try { await enableTerminal(project); }
          finally { exit.disabled = false; panel.oncancel = close; }
          if (dialog === panel) open();
        });
      }
    }
    element('p', name);
    button(local ? 'Switch project' : 'Disconnect / switch project', () => { session = null; open(); });
    const query = field(local ? 'Search notes or leave blank for recent' : 'Search project and global memories');
    const results = document.createElement('section');
    const file = editorContext();
    if (file) {
      const { filename, selection, tooLong } = file;
      element('strong', filename);
      button(local ? 'Notes for this file' : 'Search Cloud for this filename', () => {
        query.value = filename;
        refresh(0, filename);
      });
      if (tooLong || (selection?.length && filename.length + 1 + selection.length > 4000)) {
        element('p', 'Select a shorter passage to remember it. Notes can have up to 4,000 characters including the filename.');
      } else if (selection?.trim()) {
        const review = element('section', '');
        review.hidden = true;
        const draft = field('Review the note for ' + name + '. Remove secrets before saving.', 'textarea', review);
        draft.rows = 5;
        button(local ? 'Save to this project' : 'Save to Memro Cloud', async () => {
          const { content } = tools.note(draft.value);
          ++revision;
          clearTimeout(timer);
          const result = local ? await localRequest(project, 'remember', { content }) :
            await request('/memory', { content, project_id: project, memory_type: 'semantic' });
          if (dialog !== panel) return null;
          const confirmed = local ? result?.saved || result?.duplicate : typeof result?.id === 'string' && result.id.trim();
          if (!confirmed) {
            throw Error('Could not confirm the save. Search your notes before retrying.');
          }
          if (draft.value.trim() === content) {
            draft.value = '';
            review.hidden = true;
          }
          return result.duplicate ? 'Already in this project.' : 'Saved to ' + name + '.';
        }, review);
        button('Cancel', () => { review.hidden = true; draft.value = ''; }, review);
        button('Remember selection', () => {
          if (review.hidden) draft.value = filename + '\n' + selection;
          review.hidden = false;
          draft.focus();
        });
      }
    }
    async function recall(version, filename) {
      results.replaceChildren();
      const params = new URLSearchParams({ query: query.value.trim() || 'project decisions rules and fixes', project_id: project, limit: '6' });
      const data = local ? await localRequest(project, 'recall', { query: query.value.trim() }) : await request('/search?' + params);
      if (version !== revision || dialog !== panel) return;
      const matches = (data.results || []).filter(m => (!m.project_id || m.project_id === project) && m.content &&
        (!filename || mentionsFile(m.content, filename)));
      for (const m of matches) {
        element('p', m.content, results);
        button('Copy for chat', async () => {
          await navigator.clipboard.writeText(m.content);
          return 'Copied. Review before pasting into chat.';
        }, results);
      }
      return matches.length ? '' : 'No matching memories.';
    }
    let revision = 0;
    function refresh(delay = 0, filename) {
      const version = ++revision;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        if (dialog !== panel || version !== revision) return;
        status.textContent = 'Looking up notes...';
        try {
          const message = await recall(version, filename);
          if (version === revision) status.textContent = message;
        } catch (err) {
          if (version === revision) status.textContent = err.message;
        }
      }, delay);
    }
    query.oninput = () => refresh(300);
    if (!local) button('Agents', async () => {
      const version = ++revision;
      clearTimeout(timer);
      results.replaceChildren();
      let data;
      try {
        data = await request('/coordination/active');
      } catch (error) {
        if (version !== revision || dialog !== panel) return null;
        throw error;
      }
      if (version !== revision || dialog !== panel) return null;
      const agents = (data.claims || []).filter(c => /^agents\/[\w.:-]+$/.test(c.resource));
      for (const agent of agents) {
        const to = agent.resource.slice(7);
        element('strong', to, results);
        element('p', agent.reason || '', results);
        const draft = field('Message to ' + to, 'textarea', results);
        button('Send to ' + to, async () => {
          const intent = draft.value.trim();
          if (!intent) throw Error('Enter a message.');
          await request('/coordination/intent', { resource: 'inbox/' + to, intent, session_id: 'acode-' + crypto.randomUUID(), ttl_seconds: 7200 });
          if (draft.value.trim() === intent) draft.value = '';
          return 'Queued for ' + to + ' for up to two hours.';
        }, results);
      }
      return agents.length ? 'Active agents across your account' : 'No active agents.';
    });
    panel.append(status, results);
    refresh();
  }

  acode.setPluginInit(id, () => commands.addCommand({ name: id, description: 'Memro: Project memory', exec: () => open() }));
  acode.setPluginUnmount(id, () => {
    close();
    session = null;
    commands.removeCommand(id);
  });
})();
