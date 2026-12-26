// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
(() => {
  const id = 'co.memro.memory';
  const commands = acode.require('commands');
  let session, dialog, pending;

  // Match repoIdentity in cli/src/hook.js. A pinned .memro/project takes precedence.
  async function projectId(input) {
    if (/^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(input)) return input;
    const repo = input.replace(/^https?:\/\//i, '').replace(/^git@([^:]+):/, '$1/')
      .replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
    if (!/^[\w.-]+(?:\/[\w.-]+){2,}$/.test(repo)) throw Error('Enter host/owner/repo or a project ID.');
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(repo));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }

  function request(path, body) {
    const owner = dialog;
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
      const token = pending = { owner };
      token.id = http.sendRequest('https://api.memro.co' + path, options, response => {
        if (response.status < 200 || response.status >= 300) return failed(response);
        try { resolve(body ? null : JSON.parse(response.data)); }
        catch { reject(Error('Invalid Memro response.')); }
      }, failed);
    }).finally(() => { if (pending?.owner === owner) pending = null; });
  }

  function close() {
    if (pending?.id != null) globalThis.cordova.plugin.http.abort?.(pending.id, () => {}, () => {});
    pending = null;
    dialog?.remove();
    dialog = null;
  }

  function open() {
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
          status.textContent = await fn() || '';
        } catch (e) {
          status.textContent = e instanceof TypeError ? 'Connection failed. Check your network and try again.' : e.message;
        } finally { busy = false; }
      };
      return btn;
    }
    function field(label, type = 'text', parent = panel) {
      const input = element(type === 'textarea' ? 'textarea' : 'input', '', element('label', label, parent));
      if (type !== 'textarea') input.type = type;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.style.cssText += ';display:block;box-sizing:border-box;width:100%;padding:10px;background:#101318;border:1px solid #596475;border-radius:8px;font-size:16px';
      return input;
    }
    button('Close').onclick = close;
    element('h2', 'Memro');
    panel.showModal();
    if (!session) {
      element('p', 'Use a dedicated key from app.memro.co. It stays in memory until disconnect or reload.');
      const key = field('Memro API key', 'password');
      const repo = field('host/owner/repo or .memro/project ID');
      repo.placeholder = 'github.com/owner/repo';
      button('Connect and recall', async () => {
        if (!key.value.trim()) throw Error('Enter your API key.');
        const name = repo.value.trim();
        const project = await projectId(name);
        if (dialog !== panel) return;
        session = { key: key.value.trim(), name, project };
        key.value = '';
        open();
      });
      panel.append(status);
      return;
    }
    const { name, project } = session;
    element('p', name);
    button('Disconnect / switch project').onclick = () => { session = null; open(); };
    const query = field('Search project and global memories');
    const results = document.createElement('section');
    async function recall() {
      results.replaceChildren();
      const params = new URLSearchParams({ query: query.value.trim() || 'project decisions rules and fixes', project_id: project, limit: '6' });
      const data = await request('/search?' + params);
      const matches = (data.results || []).filter(m => (!m.project_id || m.project_id === project) && m.content);
      for (const m of matches) {
        element('p', m.content, results);
        button('Copy for chat', async () => {
          await navigator.clipboard.writeText(m.content);
          return 'Copied. Review before pasting into chat.';
        }, results);
      }
      return matches.length ? '' : 'No matching memories.';
    }
    const search = button('Recall', recall);
    button('Agents', async () => {
      results.replaceChildren();
      const data = await request('/coordination/active');
      const agents = (data.claims || []).filter(c => /^agents\/[\w.:-]+$/.test(c.resource));
      for (const agent of agents) {
        const to = agent.resource.slice(7);
        element('strong', to, results);
        element('p', agent.reason || '', results);
        const draft = field('Message to ' + to, 'textarea', results);
        button('Send to ' + to, async () => {
          const intent = draft.value.trim();
          if (!intent) throw Error('Enter a message.');
          await request('/coordination/intent', { resource: 'inbox/' + to, intent, session_id: 'acode', ttl_seconds: 7200 });
          if (draft.value.trim() === intent) draft.value = '';
          return 'Queued for ' + to + ' for up to two hours.';
        }, results);
      }
      return agents.length ? 'Active agents across your account' : 'No active agents.';
    });
    panel.append(status, results);
    const note = field('New project decision · leave out secrets', 'textarea');
    button('Remember', async () => {
      const content = note.value.trim();
      if (!content) throw Error('Write a decision first.');
      await request('/memory', { content, memory_type: 'semantic', project_id: project });
      if (note.value.trim() === content) note.value = '';
      return 'Saved to ' + name;
    });
    search.click();
  }

  acode.setPluginInit(id, () => commands.addCommand({ name: id, description: 'Memro: Project memory', exec: open }));
  acode.setPluginUnmount(id, () => {
    close();
    session = null;
    commands.removeCommand(id);
  });
})();
