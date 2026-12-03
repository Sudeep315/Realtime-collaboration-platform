import {
  OTClient,
  applyOp,
  diffToOp,
  transformSelection
} from '/shared/ot.js';
import { marked } from '/vendor/marked.esm.js';

const $ = (id) => document.getElementById(id);

const state = {
  token: sessionStorage.getItem('syncpulse_token') || null,
  user: null,
  socket: null,
  simulatedOffline: false,
  documents: [],
  activeDocId: null,
  activeDocMeta: null,
  activeRole: null,
  shareTokenFromUrl: new URLSearchParams(window.location.search).get('share') || null,
  permissions: [],
  comments: [],
  presence: [],
  remoteCursors: new Map(), // socketId -> { userId, username, displayName, avatarColor, selection }
  notifications: [],
  otClient: new OTClient(0),
  inflightClientOpId: null,
  lastSyncedLocalText: '',
  telemetryLog: [],
  pingInterval: null,
  selectedHistoryRev: null
};

// --- HTTP Helper ---
async function api(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (state.token) {
    headers.Authorization = `Bearer ${state.token}`;
  }
  const res = await fetch(`/api${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSafeMarkdown(text) {
  // Escape raw HTML tags first so Markdown renders safely without XSS
  const escaped = String(text)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return marked.parse(escaped, { breaks: true, gfm: true });
}

function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function showToast(title, message) {
  const container = $('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<div class="toast-title">${escapeHtml(title)}</div><div>${escapeHtml(message)}</div>`;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

function pushTelemetry(label, detail) {
  state.telemetryLog.unshift({
    time: new Date().toLocaleTimeString([], { hour12: false }),
    label,
    detail
  });
  if (state.telemetryLog.length > 40) state.telemetryLog.pop();
  renderTelemetry();
}

// --- Auth ---
async function loadDemoUsers() {
  try {
    const { users } = await api('/auth/demo-users');
    const container = $('demo-users-list');
    container.innerHTML = '';
    for (const u of users) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'demo-user-btn';
      btn.innerHTML = `
        <span class="avatar xs" style="background:${escapeHtml(u.avatarColor)}">${escapeHtml(initials(u.displayName))}</span>
        <span>${escapeHtml(u.displayName)} (@${escapeHtml(u.username)})</span>
      `;
      btn.addEventListener('click', () => loginWithCredentials(u.username, 'password123'));
      container.appendChild(btn);
    }
  } catch {
    // ignore
  }
}

async function loginWithCredentials(identifier, password) {
  $('auth-error').classList.add('hidden');
  try {
    const data = await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ identifier, password })
    });
    onAuthenticated(data);
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').classList.remove('hidden');
  }
}

async function onAuthenticated({ user, token }) {
  state.user = user;
  state.token = token;
  sessionStorage.setItem('syncpulse_token', token);

  $('auth-screen').classList.add('hidden');
  $('app-shell').classList.remove('hidden');

  $('current-user-avatar').style.background = user.avatarColor;
  $('current-user-avatar').textContent = initials(user.displayName);
  $('current-user-name').textContent = user.displayName;
  $('current-user-handle').textContent = `@${user.username}`;

  connectSocket();
  await Promise.all([loadDocuments(), loadNotifications()]);

  // Handle share link if present in URL
  if (state.shareTokenFromUrl) {
    try {
      const resolved = await api(`/documents/by-share/${encodeURIComponent(state.shareTokenFromUrl)}`);
      await openDocument(resolved.documentId, state.shareTokenFromUrl);
      return;
    } catch (err) {
      showToast('Share link unavailable', err.message);
    }
  }

  if (state.documents.length > 0 && !state.activeDocId) {
    await openDocument(state.documents[0].id);
  }
}

function logout() {
  sessionStorage.removeItem('syncpulse_token');
  state.token = null;
  state.user = null;
  state.activeDocId = null;
  if (state.pingInterval) clearInterval(state.pingInterval);
  if (state.socket) {
    state.socket.disconnect();
    state.socket = null;
  }
  $('app-shell').classList.add('hidden');
  $('auth-screen').classList.remove('hidden');
}

// --- Socket.IO Connection & Real-Time Events ---
function setConnectionUi(status, text) {
  const dot = $('ws-status-dot');
  dot.className = `status-dot ${status}`;
  $('ws-status-text').textContent = text;
}

function connectSocket() {
  if (state.socket) {
    state.socket.disconnect();
  }

  const socket = window.io({
    auth: { token: state.token },
    reconnection: true,
    reconnectionDelay: 800
  });
  state.socket = socket;

  socket.on('connect', () => {
    setConnectionUi('online', socket.recovered ? 'Recovered' : 'Connected');
    measureLatency();
    if (state.activeDocId && !state.simulatedOffline) {
      rejoinActiveDocument();
    }
  });

  socket.on('disconnect', () => {
    setConnectionUi('offline', state.simulatedOffline ? 'Simulated Offline' : 'Disconnected');
  });

  socket.io.on('reconnect_attempt', () => {
    setConnectionUi('reconnecting', 'Reconnecting...');
  });

  socket.on('connect_error', (err) => {
    setConnectionUi('offline', 'Auth Error');
    if (err.message === 'UNAUTHORIZED') {
      logout();
    }
  });

  socket.on('doc:presence', ({ docId, presence }) => {
    if (docId !== state.activeDocId) return;
    state.presence = presence;
    const activeIds = new Set(presence.map((p) => p.socketId));
    for (const sid of state.remoteCursors.keys()) {
      if (!activeIds.has(sid)) state.remoteCursors.delete(sid);
    }
    for (const p of presence) {
      if (p.socketId !== socket.id && p.selection) {
        state.remoteCursors.set(p.socketId, p);
      }
    }
    renderPresence();
    renderRemoteCursors();
  });

  socket.on('doc:op', (msg) => {
    if (msg.docId !== state.activeDocId) return;
    applyIncomingRemoteOp(msg);
  });

  socket.on('doc:cursor', (msg) => {
    if (msg.docId !== state.activeDocId) return;
    if (msg.selection) {
      state.remoteCursors.set(msg.socketId, msg);
    } else {
      state.remoteCursors.delete(msg.socketId);
    }
    renderRemoteCursors();
  });

  socket.on('doc:comment_added', ({ docId, comment }) => {
    if (docId !== state.activeDocId) return;
    if (!state.comments.some((c) => c.id === comment.id)) {
      state.comments.push(comment);
      renderComments();
    }
  });

  socket.on('doc:comment_updated', ({ docId, comment }) => {
    if (docId !== state.activeDocId) return;
    const idx = state.comments.findIndex((c) => c.id === comment.id);
    if (idx !== -1) {
      state.comments[idx] = comment;
      renderComments();
    }
  });

  socket.on('doc:permissions_updated', ({ docId, permissions }) => {
    if (docId !== state.activeDocId) return;
    state.permissions = permissions;
    renderPermissionsModal();
  });

  socket.on('doc:access_changed', async ({ docId, role }) => {
    await loadDocuments();
    if (docId === state.activeDocId) {
      if (!role) {
        showToast('Access revoked', 'You no longer have access to this document.');
        clearActiveDocument();
      } else {
        state.activeRole = role;
        applyRolePermissions();
        showToast('Role updated', `Your permission is now "${role}".`);
      }
    }
  });

  socket.on('doc:meta_updated', ({ docId, title, linkAccess }) => {
    loadDocuments();
    if (docId === state.activeDocId && state.activeDocMeta) {
      state.activeDocMeta.title = title;
      state.activeDocMeta.linkAccess = linkAccess;
      $('doc-title-input').value = title;
      $('link-access-select').value = linkAccess;
    }
  });

  socket.on('doc:deleted', ({ docId }) => {
    loadDocuments();
    if (docId === state.activeDocId) {
      showToast('Document deleted', 'The owner deleted the active document.');
      clearActiveDocument();
    }
  });

  socket.on('notification:new', (note) => {
    state.notifications.unshift(note);
    renderNotifications();
    showToast(note.title, note.message);
  });

  if (state.pingInterval) clearInterval(state.pingInterval);
  state.pingInterval = setInterval(measureLatency, 5000);
}

function measureLatency() {
  if (!state.socket || !state.socket.connected) return;
  const start = performance.now();
  state.socket.emit('doc:ping', () => {
    const rtt = Math.round(performance.now() - start);
    $('ws-latency').textContent = `${rtt} ms`;
  });
}

// --- Documents & Joining ---
async function loadDocuments() {
  const { documents } = await api('/documents');
  state.documents = documents;
  renderDocList();
}

function renderDocList() {
  const list = $('doc-list');
  list.innerHTML = '';
  for (const doc of state.documents) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `doc-item${doc.id === state.activeDocId ? ' active' : ''}`;
    btn.innerHTML = `
      <div class="doc-item-title">${escapeHtml(doc.title)}</div>
      <div class="doc-item-meta">
        <span class="role-badge ${escapeHtml(doc.myRole)}">${escapeHtml(doc.myRole)}</span>
        <span>r${doc.revision}</span>
        <span>${doc.memberCount} members</span>
      </div>
    `;
    btn.addEventListener('click', () => openDocument(doc.id));
    list.appendChild(btn);
  }
}

function clearActiveDocument() {
  state.activeDocId = null;
  state.activeDocMeta = null;
  state.activeRole = null;
  state.presence = [];
  state.remoteCursors.clear();
  $('editor-stage').classList.add('hidden');
  $('collab-panel').classList.add('hidden');
  $('empty-state').classList.remove('hidden');
  $('doc-title-input').value = '';
  $('doc-title-input').disabled = true;
  $('my-role-badge').classList.add('hidden');
  $('btn-history').disabled = true;
  $('btn-share').disabled = true;
  renderPresence();
  renderDocList();
}

async function openDocument(docId, shareToken = null) {
  if (!state.socket || !state.socket.connected) {
    // Fallback REST load if socket still connecting
    const query = shareToken ? `?shareToken=${encodeURIComponent(shareToken)}` : '';
    const data = await api(`/documents/${docId}${query}`);
    mountDocumentSnapshot(data.document, data.role, data.permissions, data.comments, []);
    return;
  }

  state.activeDocId = docId;
  state.remoteCursors.clear();
  state.telemetryLog = [];

  state.socket.emit(
    'doc:join',
    { docId, shareToken: shareToken || state.shareTokenFromUrl },
    (res) => {
      if (!res.ok) {
        showToast('Cannot open document', res.message || res.error);
        return;
      }
      mountDocumentSnapshot(
        res.doc,
        res.role,
        res.permissions,
        res.comments,
        res.presence
      );
      pushTelemetry('JOIN', `Synced snapshot at rev #${res.doc.revision} (${res.role})`);
      loadDocuments();
    }
  );
}

function rejoinActiveDocument() {
  if (!state.activeDocId || !state.socket?.connected) return;
  const lastKnownRevision = state.otClient.revision;

  state.socket.emit(
    'doc:join',
    {
      docId: state.activeDocId,
      shareToken: state.shareTokenFromUrl,
      lastKnownRevision
    },
    (res) => {
      if (!res.ok) {
        showToast('Re-sync error', res.message);
        return;
      }

      if (res.syncMode === 'delta') {
        pushTelemetry(
          'RECONNECT_DELTA',
          `Replaying ${res.missedRevisions.length} missed revisions from rev #${lastKnownRevision}`
        );
        for (const rev of res.missedRevisions) {
          if (state.inflightClientOpId && rev.clientOpId === state.inflightClientOpId) {
            state.inflightClientOpId = null;
            const next = state.otClient.serverAck(rev.revision);
            if (next) {
              // Wait until loop finishes to emit next
            }
          } else {
            applyIncomingRemoteOp({
              docId: res.doc.id,
              revision: rev.revision,
              op: rev.op,
              author: { displayName: rev.authorDisplayName }
            });
          }
        }
        state.presence = res.presence;
        state.comments = res.comments;
        state.permissions = res.permissions;
        renderPresence();
        renderComments();

        // Flush pending inflight op if still unsent
        if (state.otClient.inflight && !state.inflightClientOpId) {
          emitOpToServer(state.otClient.revision, state.otClient.inflight);
        }
      } else {
        mountDocumentSnapshot(
          res.doc,
          res.role,
          res.permissions,
          res.comments,
          res.presence
        );
        pushTelemetry('RECONNECT_SNAP', `Full snapshot at rev #${res.doc.revision}`);
      }
      updateOtStatusUi();
    }
  );
}

function mountDocumentSnapshot(doc, role, permissions, comments, presence) {
  state.activeDocId = doc.id;
  state.activeDocMeta = doc;
  state.activeRole = role;
  state.permissions = permissions || [];
  state.comments = comments || [];
  state.presence = presence || [];
  state.otClient.reset(doc.revision);
  state.inflightClientOpId = null;
  state.lastSyncedLocalText = doc.content || '';

  $('empty-state').classList.add('hidden');
  $('editor-stage').classList.remove('hidden');
  $('collab-panel').classList.remove('hidden');

  $('doc-title-input').value = doc.title;
  $('btn-history').disabled = false;
  $('btn-share').disabled = false;

  const editor = $('doc-editor');
  editor.value = state.lastSyncedLocalText;

  applyRolePermissions();
  renderDocList();
  renderPresence();
  renderComments();
  renderMarkdownPreview();
  updateEditorStats();
  updateOtStatusUi();
  renderRemoteCursors();
}

function applyRolePermissions() {
  const role = state.activeRole;
  const badge = $('my-role-badge');
  badge.textContent = role;
  badge.className = `role-badge ${role}`;
  badge.classList.remove('hidden');

  const canEdit = role === 'owner' || role === 'editor';
  const canComment = canEdit || role === 'commenter';

  $('doc-editor').readOnly = !canEdit;
  $('doc-title-input').disabled = !canEdit;

  if (canEdit) {
    $('readonly-banner').classList.add('hidden');
  } else {
    $('readonly-role-label').textContent = role;
    $('readonly-banner').classList.remove('hidden');
  }

  $('comment-input').disabled = !canComment;
  $('comment-line').disabled = !canComment;
  $('btn-post-comment').disabled = !canComment;
}

// --- Local Editing & OT Send Loop ---
function handleEditorInput() {
  if (state.activeRole !== 'owner' && state.activeRole !== 'editor') return;

  const editor = $('doc-editor');
  const nextText = editor.value;
  if (nextText === state.lastSyncedLocalText) return;

  const op = diffToOp(state.lastSyncedLocalText, nextText, editor.selectionEnd);
  state.lastSyncedLocalText = nextText;

  const toSend = state.otClient.applyLocal(op);
  pushTelemetry('LOCAL_OP', `state=${state.otClient.stateName} op=${JSON.stringify(op)}`);

  if (toSend && !state.simulatedOffline && state.socket?.connected) {
    emitOpToServer(toSend.revision, toSend.op);
  }

  renderMarkdownPreview();
  updateEditorStats();
  updateOtStatusUi();
  emitCursorPosition();
  renderRemoteCursors();
}

function emitOpToServer(baseRevision, op) {
  if (!state.socket?.connected || state.simulatedOffline || !state.activeDocId) return;

  const clientOpId = crypto.randomUUID();
  state.inflightClientOpId = clientOpId;
  updateOtStatusUi();

  state.socket.emit(
    'doc:op',
    {
      docId: state.activeDocId,
      baseRevision,
      op,
      clientOpId
    },
    (ack) => {
      if (!ack || !ack.ok) {
        pushTelemetry('OP_ERROR', ack?.message || 'Failed to commit operation');
        showToast('Sync error', ack?.message || 'Operation rejected');
        state.inflightClientOpId = null;
        return;
      }

      if (ack.clientOpId && ack.clientOpId !== state.inflightClientOpId) {
        return;
      }

      state.inflightClientOpId = null;
      const nextToSend = state.otClient.serverAck(ack.revision);
      pushTelemetry(
        'SERVER_ACK',
        `rev=#${ack.revision}${ack.noop ? ' (noop after transform)' : ''}`
      );
      updateOtStatusUi();

      if (nextToSend && !state.simulatedOffline && state.socket?.connected) {
        emitOpToServer(nextToSend.revision, nextToSend.op);
      }
    }
  );
}

function applyIncomingRemoteOp(msg) {
  if (msg.revision <= state.otClient.revision) return;
  const editor = $('doc-editor');
  const prevSel = {
    start: editor.selectionStart,
    end: editor.selectionEnd
  };
  const wasFocused = document.activeElement === editor;

  const transformedOp = state.otClient.applyRemote(msg.op, msg.revision);
  const nextText = applyOp(state.lastSyncedLocalText, transformedOp);
  state.lastSyncedLocalText = nextText;

  const prevScroll = editor.scrollTop;
  editor.value = nextText;
  editor.scrollTop = prevScroll;

  const newSel = transformSelection(prevSel, transformedOp, false);
  if (wasFocused && newSel) {
    editor.setSelectionRange(newSel.start, newSel.end);
  }

  // Transform stored remote cursors so positions remain aligned
  for (const cursor of state.remoteCursors.values()) {
    if (cursor.selection) {
      cursor.selection = transformSelection(cursor.selection, transformedOp, false);
    }
  }

  const authorName = msg.author?.displayName || 'Collaborator';
  pushTelemetry(
    'REMOTE_OP',
    `rev=#${msg.revision} by ${authorName} transformed=${JSON.stringify(transformedOp)}`
  );

  renderMarkdownPreview();
  updateEditorStats();
  updateOtStatusUi();
  renderRemoteCursors();
}

function emitCursorPosition() {
  if (!state.socket?.connected || state.simulatedOffline || !state.activeDocId) return;
  const editor = $('doc-editor');
  state.socket.emit('doc:cursor', {
    docId: state.activeDocId,
    selection: {
      start: editor.selectionStart,
      end: editor.selectionEnd
    }
  });
}

// --- Remote Cursor Mirror Rendering ---
function renderRemoteCursors() {
  const overlay = $('cursor-overlay');
  const mirror = $('editor-mirror');
  const editor = $('doc-editor');
  overlay.innerHTML = '';

  if (!state.activeDocId || state.remoteCursors.size === 0) return;

  const text = state.lastSyncedLocalText;
  mirror.textContent = text;
  mirror.scrollTop = editor.scrollTop;

  const textNode = mirror.firstChild;
  if (!textNode) return;

  const mirrorRect = mirror.getBoundingClientRect();

  for (const remote of state.remoteCursors.values()) {
    if (!remote.selection) continue;
    const transformed = state.otClient.transformRemoteSelection(remote.selection);
    if (!transformed) continue;

    const start = Math.max(0, Math.min(text.length, transformed.start));
    const end = Math.max(0, Math.min(text.length, transformed.end));

    // Selection range highlight
    if (end > start) {
      try {
        const selRange = document.createRange();
        selRange.setStart(textNode, start);
        selRange.setEnd(textNode, end);
        for (const r of selRange.getClientRects()) {
          const box = document.createElement('div');
          box.className = 'remote-sel-rect';
          box.style.background = remote.avatarColor;
          box.style.left = `${r.left - mirrorRect.left}px`;
          box.style.top = `${r.top - mirrorRect.top}px`;
          box.style.width = `${Math.max(2, r.width)}px`;
          box.style.height = `${r.height}px`;
          overlay.appendChild(box);
        }
      } catch {
        // ignore range boundary edge case
      }
    }

    // Caret marker at `end`
    try {
      const caretRange = document.createRange();
      caretRange.setStart(textNode, end);
      caretRange.setEnd(textNode, end);
      const rect = caretRange.getBoundingClientRect();
      const top = rect.top - mirrorRect.top;
      const left = rect.left - mirrorRect.left;
      const height = rect.height || 20;

      if (top + height < 0 || top > mirrorRect.height) continue;

      const caret = document.createElement('div');
      caret.className = 'remote-caret';
      caret.style.background = remote.avatarColor;
      caret.style.left = `${left}px`;
      caret.style.top = `${top}px`;
      caret.style.height = `${height}px`;

      const tag = document.createElement('div');
      tag.className = 'remote-caret-tag';
      tag.style.background = remote.avatarColor;
      tag.textContent = remote.displayName;
      caret.appendChild(tag);

      overlay.appendChild(caret);
    } catch {
      // ignore
    }
  }
}

// --- UI Renderers ---
function updateOtStatusUi() {
  const badge = $('ot-sync-badge');
  const st = state.otClient.stateName;
  const rev = state.otClient.revision;

  if (state.simulatedOffline) {
    badge.className = 'ot-badge buffered';
    badge.textContent = `Offline Queue · rev #${rev}`;
  } else if (st === 'synchronized') {
    badge.className = 'ot-badge synced';
    badge.textContent = `Synchronized · rev #${rev}`;
  } else if (st === 'awaitingConfirm') {
    badge.className = 'ot-badge syncing';
    badge.textContent = `Syncing... · rev #${rev}`;
  } else {
    badge.className = 'ot-badge buffered';
    badge.textContent = `Buffered · rev #${rev}`;
  }

  renderTelemetry();
}

function renderTelemetry() {
  $('tele-state').textContent = state.otClient.stateName;
  $('tele-rev').textContent = String(state.otClient.revision);
  $('tele-inflight').textContent = state.otClient.inflight
    ? JSON.stringify(state.otClient.inflight)
    : 'null';
  $('tele-buffer').textContent = state.otClient.buffer
    ? JSON.stringify(state.otClient.buffer)
    : 'null';

  const logEl = $('tele-log');
  logEl.innerHTML = '';
  for (const item of state.telemetryLog) {
    const row = document.createElement('div');
    row.className = 'tele-log-entry';
    row.textContent = `[${item.time}] ${item.label}: ${item.detail}`;
    logEl.appendChild(row);
  }
}

function renderMarkdownPreview() {
  $('markdown-preview').innerHTML = renderSafeMarkdown(state.lastSyncedLocalText);
}

function updateEditorStats() {
  const editor = $('doc-editor');
  const text = editor.value;
  const pos = editor.selectionStart || 0;
  const before = text.slice(0, pos);
  const lines = before.split('\n');
  const ln = lines.length;
  const col = lines[lines.length - 1].length + 1;
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;

  $('cursor-coords').textContent = `Ln ${ln}, Col ${col}`;
  $('doc-stats').textContent = `${text.length} chars · ${words} words`;
}

function renderPresence() {
  const bar = $('presence-bar');
  bar.innerHTML = '';
  const uniqueByUser = new Map();
  for (const p of state.presence) {
    uniqueByUser.set(p.userId, p);
  }
  for (const p of uniqueByUser.values()) {
    const av = document.createElement('div');
    av.className = 'presence-avatar';
    av.style.background = p.avatarColor;
    av.title = `${p.displayName} (@${p.username}) · ${p.role}`;
    av.textContent = initials(p.displayName);
    bar.appendChild(av);
  }
}

function renderComments() {
  const list = $('comments-list');
  list.innerHTML = '';
  const openCount = state.comments.filter((c) => !c.resolved).length;
  $('comment-count').textContent = String(openCount);

  if (state.comments.length === 0) {
    list.innerHTML = '<div class="muted" style="font-size:12px;">No comments yet. Mention teammates with @username.</div>';
    return;
  }

  const canResolve =
    state.activeRole === 'owner' ||
    state.activeRole === 'editor' ||
    state.activeRole === 'commenter';

  for (const c of state.comments) {
    const card = document.createElement('div');
    card.className = `comment-card${c.resolved ? ' resolved' : ''}`;
    card.innerHTML = `
      <div class="comment-header">
        <div class="comment-author">
          <span class="avatar xs" style="background:${escapeHtml(c.authorColor)}">${escapeHtml(initials(c.authorDisplayName))}</span>
          <span>${escapeHtml(c.authorDisplayName)}</span>
        </div>
        ${c.anchorLine ? `<span class="role-badge">Line ${c.anchorLine}</span>` : ''}
      </div>
      <div class="comment-body">${escapeHtml(c.body)}</div>
      <div class="comment-meta">
        <span>${formatTime(c.createdAt)}</span>
        ${
          canResolve
            ? `<button class="btn btn-ghost btn-xs" type="button">${c.resolved ? 'Reopen' : 'Resolve'}</button>`
            : ''
        }
      </div>
    `;
    const btn = card.querySelector('button');
    if (btn) {
      btn.addEventListener('click', async () => {
        await api(`/documents/${state.activeDocId}/comments/${c.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ resolved: !c.resolved })
        });
      });
    }
    list.appendChild(card);
  }
}

// --- Notifications ---
async function loadNotifications() {
  const { notifications } = await api('/notifications');
  state.notifications = notifications;
  renderNotifications();
}

function renderNotifications() {
  const unread = state.notifications.filter((n) => !n.isRead).length;
  const badge = $('notif-badge');
  if (unread > 0) {
    badge.textContent = String(unread);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  const list = $('notif-list');
  list.innerHTML = '';
  if (state.notifications.length === 0) {
    list.innerHTML = '<div class="notif-item muted">No notifications yet.</div>';
    return;
  }

  for (const n of state.notifications) {
    const item = document.createElement('div');
    item.className = `notif-item${n.isRead ? '' : ' unread'}`;
    item.innerHTML = `
      <div class="notif-item-title">${escapeHtml(n.title)}</div>
      <div class="notif-item-msg">${escapeHtml(n.message)}</div>
      <div class="notif-item-time">${formatTime(n.createdAt)}</div>
    `;
    item.addEventListener('click', async () => {
      if (!n.isRead) {
        await api(`/notifications/${n.id}/read`, { method: 'POST' });
        n.isRead = true;
        renderNotifications();
      }
      if (n.docId) {
        $('notif-dropdown').classList.add('hidden');
        await openDocument(n.docId);
      }
    });
    list.appendChild(item);
  }
}

// --- Share & Permissions Modal ---
function renderPermissionsModal() {
  if (!state.activeDocMeta) return;
  const isOwner = state.activeRole === 'owner';

  $('share-owner-controls').classList.toggle('hidden', !isOwner);
  $('delete-doc-zone').classList.toggle('hidden', !isOwner);

  if (isOwner) {
    $('link-access-select').value = state.activeDocMeta.linkAccess || 'none';
    const token = state.activeDocMeta.shareToken || '';
    $('share-link-url').value = `${window.location.origin}/?share=${token}`;
  }

  const list = $('permissions-list');
  list.innerHTML = '';
  for (const p of state.permissions) {
    const row = document.createElement('div');
    row.className = 'perm-row';
    const isSelfOwner = p.role === 'owner';

    row.innerHTML = `
      <div class="perm-user">
        <span class="avatar xs" style="background:${escapeHtml(p.avatarColor)}">${escapeHtml(initials(p.displayName))}</span>
        <div>
          <div style="font-weight:600;font-size:12px;">${escapeHtml(p.displayName)}</div>
          <div class="muted" style="font-size:11px;">@${escapeHtml(p.username)}</div>
        </div>
      </div>
      <div class="perm-actions"></div>
    `;

    const actions = row.querySelector('.perm-actions');
    if (isOwner && !isSelfOwner) {
      const sel = document.createElement('select');
      for (const r of ['editor', 'commenter', 'viewer']) {
        const opt = document.createElement('option');
        opt.value = r;
        opt.textContent = r;
        if (p.role === r) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', async () => {
        const data = await api(`/documents/${state.activeDocId}/permissions`, {
          method: 'PUT',
          body: JSON.stringify({ userId: p.userId, role: sel.value })
        });
        state.permissions = data.permissions;
        renderPermissionsModal();
      });

      const rem = document.createElement('button');
      rem.type = 'button';
      rem.className = 'btn btn-danger btn-xs';
      rem.textContent = 'Remove';
      rem.addEventListener('click', async () => {
        const data = await api(`/documents/${state.activeDocId}/permissions/${p.userId}`, {
          method: 'DELETE'
        });
        state.permissions = data.permissions;
        renderPermissionsModal();
      });

      actions.append(sel, rem);
    } else {
      const badge = document.createElement('span');
      badge.className = `role-badge ${p.role}`;
      badge.textContent = p.role;
      actions.appendChild(badge);
    }

    list.appendChild(row);
  }
}

// --- History Modal ---
async function openHistoryModal() {
  if (!state.activeDocId) return;
  const data = await api(`/documents/${state.activeDocId}/history`);
  const list = $('history-list');
  list.innerHTML = '';
  state.selectedHistoryRev = null;
  $('history-preview-content').textContent = '';
  $('history-preview-label').textContent = 'Select a revision';
  $('btn-restore-rev').classList.add('hidden');

  const items = [
    ...data.history,
    { revision: 0, authorDisplayName: 'Initial Snapshot', createdAt: state.activeDocMeta?.createdAt }
  ];

  for (const h of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'history-item';
    btn.innerHTML = `
      <div style="font-weight:700;font-size:12px;">Revision #${h.revision}</div>
      <div class="muted" style="font-size:11px;">${escapeHtml(h.authorDisplayName)} · ${formatTime(h.createdAt)}</div>
    `;
    btn.addEventListener('click', async () => {
      for (const el of list.querySelectorAll('.history-item')) el.classList.remove('active');
      btn.classList.add('active');
      state.selectedHistoryRev = h.revision;
      const snap = await api(`/documents/${state.activeDocId}/history?revision=${h.revision}`);
      $('history-preview-label').textContent = `Snapshot at Revision #${h.revision}`;
      $('history-preview-content').textContent = snap.content;
      const canRestore = state.activeRole === 'owner' || state.activeRole === 'editor';
      $('btn-restore-rev').classList.toggle('hidden', !canRestore);
    });
    list.appendChild(btn);
  }

  $('history-modal').classList.remove('hidden');
}

// --- Event Listeners ---
function bindEvents() {
  $('tab-login').addEventListener('click', () => {
    $('tab-login').classList.add('active');
    $('tab-register').classList.remove('active');
    $('login-form').classList.remove('hidden');
    $('register-form').classList.add('hidden');
    $('auth-error').classList.add('hidden');
  });

  $('tab-register').addEventListener('click', () => {
    $('tab-register').classList.add('active');
    $('tab-login').classList.remove('active');
    $('register-form').classList.remove('hidden');
    $('login-form').classList.add('hidden');
    $('auth-error').classList.add('hidden');
  });

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    await loginWithCredentials($('login-identifier').value, $('login-password').value);
  });

  $('register-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('auth-error').classList.add('hidden');
    try {
      const data = await api('/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          username: $('reg-username').value,
          displayName: $('reg-display').value,
          email: $('reg-email').value,
          password: $('reg-password').value
        })
      });
      onAuthenticated(data);
    } catch (err) {
      $('auth-error').textContent = err.message;
      $('auth-error').classList.remove('hidden');
    }
  });

  $('btn-logout').addEventListener('click', logout);

  // Editor events
  const editor = $('doc-editor');
  editor.addEventListener('input', handleEditorInput);
  editor.addEventListener('keyup', () => {
    updateEditorStats();
    emitCursorPosition();
  });
  editor.addEventListener('mouseup', () => {
    updateEditorStats();
    emitCursorPosition();
  });
  editor.addEventListener('scroll', () => {
    $('editor-mirror').scrollTop = editor.scrollTop;
    renderRemoteCursors();
  });

  // Title update
  let titleTimer = null;
  $('doc-title-input').addEventListener('input', () => {
    if (!state.activeDocId) return;
    clearTimeout(titleTimer);
    titleTimer = setTimeout(async () => {
      const title = $('doc-title-input').value.trim();
      if (!title) return;
      await api(`/documents/${state.activeDocId}`, {
        method: 'PATCH',
        body: JSON.stringify({ title })
      });
    }, 450);
  });

  // View mode switch
  for (const btn of document.querySelectorAll('.seg-btn')) {
    btn.addEventListener('click', () => {
      for (const b of document.querySelectorAll('.seg-btn')) b.classList.remove('active');
      btn.classList.add('active');
      const stage = $('editor-stage');
      stage.classList.remove('view-split', 'view-edit', 'view-preview');
      stage.classList.add(`view-${btn.dataset.view}`);
      renderRemoteCursors();
    });
  }

  // Simulated offline toggle for live OT conflict testing
  $('btn-offline-sim').addEventListener('click', () => {
    state.simulatedOffline = !state.simulatedOffline;
    const btn = $('btn-offline-sim');
    if (state.simulatedOffline) {
      btn.classList.add('active-sim');
      btn.textContent = 'Go Online (Flush OT)';
      if (state.socket) state.socket.disconnect();
      setConnectionUi('offline', 'Simulated Offline');
    } else {
      btn.classList.remove('active-sim');
      btn.textContent = 'Simulate Offline';
      if (state.socket) state.socket.connect();
    }
    updateOtStatusUi();
  });

  // Panel tabs
  $('ptab-comments').addEventListener('click', () => {
    $('ptab-comments').classList.add('active');
    $('ptab-telemetry').classList.remove('active');
    $('panel-comments').classList.remove('hidden');
    $('panel-telemetry').classList.add('hidden');
  });

  $('ptab-telemetry').addEventListener('click', () => {
    $('ptab-telemetry').classList.add('active');
    $('ptab-comments').classList.remove('active');
    $('panel-telemetry').classList.remove('hidden');
    $('panel-comments').classList.add('hidden');
  });

  // Comments
  $('comment-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeDocId) return;
    const body = $('comment-input').value.trim();
    if (!body) return;
    const lineVal = $('comment-line').value ? Number($('comment-line').value) : null;
    try {
      await api(`/documents/${state.activeDocId}/comments`, {
        method: 'POST',
        body: JSON.stringify({ body, anchorLine: lineVal })
      });
      $('comment-input').value = '';
      $('comment-line').value = '';
    } catch (err) {
      showToast('Comment failed', err.message);
    }
  });

  // Notifications dropdown
  $('btn-notifications').addEventListener('click', (e) => {
    e.stopPropagation();
    $('notif-dropdown').classList.toggle('hidden');
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.notif-wrap')) {
      $('notif-dropdown').classList.add('hidden');
    }
  });
  $('btn-read-all').addEventListener('click', async () => {
    await api('/notifications/read-all', { method: 'POST' });
    for (const n of state.notifications) n.isRead = true;
    renderNotifications();
  });

  // New document modal
  $('btn-new-doc').addEventListener('click', () => {
    $('new-doc-title').value = '';
    $('new-doc-modal').classList.remove('hidden');
    $('new-doc-title').focus();
  });
  $('new-doc-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { document: doc } = await api('/documents', {
      method: 'POST',
      body: JSON.stringify({
        title: $('new-doc-title').value,
        linkAccess: $('new-doc-link-access').value,
        content: `# ${$('new-doc-title').value.trim()}\n\nStart collaborating here...\n`
      })
    });
    $('new-doc-modal').classList.add('hidden');
    await loadDocuments();
    await openDocument(doc.id);
  });

  // Share modal
  $('btn-share').addEventListener('click', async () => {
    if (!state.activeDocId) return;
    const { permissions } = await api(`/documents/${state.activeDocId}/permissions`);
    state.permissions = permissions;
    renderPermissionsModal();
    $('share-modal').classList.remove('hidden');
  });

  $('invite-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { permissions } = await api(`/documents/${state.activeDocId}/permissions`, {
        method: 'PUT',
        body: JSON.stringify({
          identifier: $('invite-identifier').value,
          role: $('invite-role').value
        })
      });
      state.permissions = permissions;
      $('invite-identifier').value = '';
      renderPermissionsModal();
      showToast('Collaborator updated', 'Invitation and live notification sent.');
    } catch (err) {
      showToast('Invite failed', err.message);
    }
  });

  $('link-access-select').addEventListener('change', async () => {
    const linkAccess = $('link-access-select').value;
    const { document: updated } = await api(`/documents/${state.activeDocId}`, {
      method: 'PATCH',
      body: JSON.stringify({ linkAccess })
    });
    state.activeDocMeta = updated;
    renderPermissionsModal();
    showToast('Share link updated', `Link access set to "${linkAccess}".`);
  });

  $('btn-copy-link').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('share-link-url').value);
    showToast('Copied', 'Share link copied to clipboard.');
  });

  $('btn-rotate-link').addEventListener('click', async () => {
    const { document: updated } = await api(`/documents/${state.activeDocId}`, {
      method: 'PATCH',
      body: JSON.stringify({ rotateShareToken: true })
    });
    state.activeDocMeta = updated;
    renderPermissionsModal();
    showToast('Link rotated', 'Previous share links are now invalid.');
  });

  $('btn-delete-doc').addEventListener('click', async () => {
    if (!state.activeDocId) return;
    await api(`/documents/${state.activeDocId}`, { method: 'DELETE' });
    $('share-modal').classList.add('hidden');
    clearActiveDocument();
    await loadDocuments();
    showToast('Deleted', 'Document permanently deleted.');
  });

  // History modal
  $('btn-history').addEventListener('click', openHistoryModal);
  $('btn-restore-rev').addEventListener('click', async () => {
    if (state.selectedHistoryRev === null || !state.activeDocId) return;
    await api(`/documents/${state.activeDocId}/restore`, {
      method: 'POST',
      body: JSON.stringify({ targetRevision: state.selectedHistoryRev })
    });
    $('history-modal').classList.add('hidden');
    await openDocument(state.activeDocId);
    showToast('Restored', `Restored document to revision #${state.selectedHistoryRev}.`);
  });

  // Close modals
  for (const btn of document.querySelectorAll('.modal-close')) {
    btn.addEventListener('click', () => {
      $(btn.dataset.close).classList.add('hidden');
    });
  }
}

// --- Bootstrap ---
async function init() {
  bindEvents();
  await loadDemoUsers();

  if (state.token) {
    try {
      const { user } = await api('/auth/me');
      await onAuthenticated({ user, token: state.token });
      return;
    } catch {
      sessionStorage.removeItem('syncpulse_token');
      state.token = null;
    }
  }
}

init();
