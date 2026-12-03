import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioClient } from 'socket.io-client';
import { createApp } from '../src/server/app.js';
import { OTClient, applyOp, diffToOp } from '../src/shared/ot.js';

function emitAck(socket, event, payload) {
  return new Promise((resolve) => {
    socket.emit(event, payload, (res) => resolve(res));
  });
}

function waitForEvent(socket, event, predicate = () => true, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);

    function handler(data) {
      if (predicate(data)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(data);
      }
    }
    socket.on(event, handler);
  });
}

describe('SyncPulse Real-Time Integration Suite', () => {
  let appCtx;
  let baseUrl;
  let aliceToken;
  let bobToken;
  let charlieToken;

  async function apiFetch(path, token, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}/api${path}`, { ...options, headers });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  function connectClient(token) {
    return new Promise((resolve, reject) => {
      const socket = ioClient(baseUrl, {
        auth: { token },
        transports: ['websocket']
      });
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', reject);
    });
  }

  before(async () => {
    appCtx = createApp({ dbPath: ':memory:', seed: true });
    await new Promise((resolve) => {
      appCtx.httpServer.listen(0, '127.0.0.1', resolve);
    });
    const addr = appCtx.httpServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const a = await apiFetch('/auth/login', null, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'alice', password: 'password123' })
    });
    const b = await apiFetch('/auth/login', null, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'bob', password: 'password123' })
    });
    const c = await apiFetch('/auth/login', null, {
      method: 'POST',
      body: JSON.stringify({ identifier: 'charlie', password: 'password123' })
    });
    aliceToken = a.body.token;
    bobToken = b.body.token;
    charlieToken = c.body.token;
  });

  after(async () => {
    await appCtx.close();
  });

  it('serves frontend HTML, CSS, JS, shared OT module, and vendor assets', async () => {
    for (const assetPath of [
      '/',
      '/styles.css',
      '/app.js',
      '/shared/ot.js',
      '/vendor/marked.esm.js',
      '/socket.io/socket.io.js',
      '/api/health'
    ]) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `Expected 200 for ${assetPath}`);
    }
  });

  it('rejects unauthenticated Socket.IO handshakes', async () => {
    await assert.rejects(
      () =>
        new Promise((resolve, reject) => {
          const s = ioClient(baseUrl, { auth: { token: 'bad-token' }, transports: ['websocket'] });
          s.once('connect', () => {
            s.disconnect();
            resolve();
          });
          s.once('connect_error', (err) => {
            s.disconnect();
            reject(err);
          });
        }),
      /UNAUTHORIZED/
    );
  });

  it('enforces RBAC permissions, real-time notifications, mentions, and share links', async () => {
    const aliceSocket = await connectClient(aliceToken);
    const bobSocket = await connectClient(bobToken);
    const charlieSocket = await connectClient(charlieToken);

    try {
      // Alice creates a private doc
      const created = await apiFetch('/documents', aliceToken, {
        method: 'POST',
        body: JSON.stringify({ title: 'RBAC Spec', content: 'Line 1\nLine 2\n', linkAccess: 'none' })
      });
      assert.equal(created.status, 201);
      const doc = created.body.document;

      // Charlie cannot join before invite
      const deniedJoin = await emitAck(charlieSocket, 'doc:join', { docId: doc.id });
      assert.equal(deniedJoin.ok, false);
      assert.equal(deniedJoin.error, 'FORBIDDEN');

      // Alice invites Bob as editor & Charlie as viewer -> both get real-time notifications
      const bobNotifP = waitForEvent(bobSocket, 'notification:new', (n) => n.docId === doc.id);
      const bobInvite = await apiFetch(`/documents/${doc.id}/permissions`, aliceToken, {
        method: 'PUT',
        body: JSON.stringify({ identifier: 'bob', role: 'editor' })
      });
      assert.equal(bobInvite.status, 200);
      const bobNotif = await bobNotifP;
      assert.equal(bobNotif.type, 'share');

      const charlieNotifP = waitForEvent(charlieSocket, 'notification:new', (n) => n.docId === doc.id);
      await apiFetch(`/documents/${doc.id}/permissions`, aliceToken, {
        method: 'PUT',
        body: JSON.stringify({ identifier: 'charlie', role: 'viewer' })
      });
      await charlieNotifP;

      // Charlie joins as viewer
      const charlieJoin = await emitAck(charlieSocket, 'doc:join', { docId: doc.id });
      assert.equal(charlieJoin.ok, true);
      assert.equal(charlieJoin.role, 'viewer');

      // Viewer cannot edit or comment
      const viewerOp = await emitAck(charlieSocket, 'doc:op', {
        docId: doc.id,
        baseRevision: 0,
        op: [{ insert: 'HACK' }, { retain: doc.content.length }]
      });
      assert.equal(viewerOp.ok, false);
      assert.equal(viewerOp.error, 'FORBIDDEN');

      const viewerComment = await apiFetch(`/documents/${doc.id}/comments`, charlieToken, {
        method: 'POST',
        body: JSON.stringify({ body: 'Should fail' })
      });
      assert.equal(viewerComment.status, 403);

      // Upgrade Charlie to commenter -> can comment and @mention Alice
      await apiFetch(`/documents/${doc.id}/permissions`, aliceToken, {
        method: 'PUT',
        body: JSON.stringify({ identifier: 'charlie', role: 'commenter' })
      });

      const aliceMentionP = waitForEvent(
        aliceSocket,
        'notification:new',
        (n) => n.type === 'mention' && n.docId === doc.id
      );
      const cmtRes = await apiFetch(`/documents/${doc.id}/comments`, charlieToken, {
        method: 'POST',
        body: JSON.stringify({ body: 'Hey @alice please review line 1', anchorLine: 1 })
      });
      assert.equal(cmtRes.status, 201);
      const mentionNotif = await aliceMentionP;
      assert.match(mentionNotif.title, /mentioned you/i);

      // Revoke Charlie -> evicted from room and notified
      const accessLostP = waitForEvent(
        charlieSocket,
        'doc:access_changed',
        (d) => d.docId === doc.id && d.role === null
      );
      const charlieUser = (await apiFetch('/auth/me', charlieToken)).body.user;
      await apiFetch(`/documents/${doc.id}/permissions/${charlieUser.id}`, aliceToken, {
        method: 'DELETE'
      });
      await accessLostP;

      // Enable share link as viewer -> Charlie can resolve and join via shareToken
      await apiFetch(`/documents/${doc.id}`, aliceToken, {
        method: 'PATCH',
        body: JSON.stringify({ linkAccess: 'viewer' })
      });
      const byShare = await apiFetch(`/documents/by-share/${doc.shareToken}`, charlieToken);
      assert.equal(byShare.status, 200);
      assert.equal(byShare.body.role, 'viewer');
    } finally {
      aliceSocket.disconnect();
      bobSocket.disconnect();
      charlieSocket.disconnect();
    }
  });

  it('converges simultaneous edits, reconnect delta sync, and revision restore', async () => {
    const aliceSocket = await connectClient(aliceToken);
    const bobSocket = await connectClient(bobToken);

    try {
      const created = await apiFetch('/documents', aliceToken, {
        method: 'POST',
        body: JSON.stringify({ title: 'Concurrent OT Test', content: 'Base Document' })
      });
      const docId = created.body.document.id;

      await apiFetch(`/documents/${docId}/permissions`, aliceToken, {
        method: 'PUT',
        body: JSON.stringify({ identifier: 'bob', role: 'editor' })
      });

      const aJoin = await emitAck(aliceSocket, 'doc:join', { docId });
      const bJoin = await emitAck(bobSocket, 'doc:join', { docId });
      assert.equal(aJoin.doc.content, 'Base Document');
      assert.equal(bJoin.doc.content, 'Base Document');

      let textA = aJoin.doc.content;
      let textB = bJoin.doc.content;
      const otA = new OTClient(aJoin.doc.revision);
      const otB = new OTClient(bJoin.doc.revision);

      // Simultaneous conflicting edits at baseRevision 0 before either receives the other's op
      const opA = diffToOp(textA, 'ALICE Base Document');
      textA = applyOp(textA, opA);
      const sendA = otA.applyLocal(opA);

      const opB = diffToOp(textB, 'Base Document BOB');
      textB = applyOp(textB, opB);
      const sendB = otB.applyLocal(opB);

      const bReceivesAP = waitForEvent(bobSocket, 'doc:op', (m) => m.docId === docId);
      const aReceivesBP = waitForEvent(aliceSocket, 'doc:op', (m) => m.docId === docId);

      // Emit concurrently
      const [ackA, ackB] = await Promise.all([
        emitAck(aliceSocket, 'doc:op', {
          docId,
          baseRevision: sendA.revision,
          op: sendA.op,
          clientOpId: 'op-a-1'
        }),
        emitAck(bobSocket, 'doc:op', {
          docId,
          baseRevision: sendB.revision,
          op: sendB.op,
          clientOpId: 'op-b-1'
        })
      ]);

      assert.equal(ackA.ok, true);
      assert.equal(ackB.ok, true);

      const [remoteForB, remoteForA] = await Promise.all([bReceivesAP, aReceivesBP]);

      // Apply acks and remote ops in deterministic client order
      if (ackA.revision === 1) {
        otA.serverAck(1);
        textA = applyOp(textA, otA.applyRemote(remoteForA.op, remoteForA.revision));
        textB = applyOp(textB, otB.applyRemote(remoteForB.op, remoteForB.revision));
        otB.serverAck(2);
      } else {
        otB.serverAck(1);
        textB = applyOp(textB, otB.applyRemote(remoteForB.op, remoteForB.revision));
        textA = applyOp(textA, otA.applyRemote(remoteForA.op, remoteForA.revision));
        otA.serverAck(2);
      }

      assert.equal(textA, 'ALICE Base Document BOB');
      assert.equal(textB, 'ALICE Base Document BOB');

      // Idempotent retry test: re-emitting op-a-1 returns duplicate=true without creating rev 3
      const retryAck = await emitAck(aliceSocket, 'doc:op', {
        docId,
        baseRevision: 0,
        op: sendA.op,
        clientOpId: 'op-a-1'
      });
      assert.equal(retryAck.ok, true);
      assert.equal(retryAck.duplicate, true);
      assert.equal(retryAck.revision, ackA.revision);

      // Reconnect delta sync test: Bob disconnects, Alice edits, Bob rejoins with lastKnownRevision
      const bobLastRev = otB.revision;
      bobSocket.disconnect();

      const opA2 = diffToOp(textA, 'ALICE Base Document BOB!');
      textA = applyOp(textA, opA2);
      const sendA2 = otA.applyLocal(opA2);
      const ackA2 = await emitAck(aliceSocket, 'doc:op', {
        docId,
        baseRevision: sendA2.revision,
        op: sendA2.op,
        clientOpId: 'op-a-2'
      });
      assert.equal(ackA2.revision, 3);
      otA.serverAck(3);

      bobSocket.connect();
      await new Promise((r) => bobSocket.once('connect', r));
      const rejoinRes = await emitAck(bobSocket, 'doc:join', {
        docId,
        lastKnownRevision: bobLastRev
      });
      assert.equal(rejoinRes.ok, true);
      assert.equal(rejoinRes.syncMode, 'delta');
      assert.equal(rejoinRes.missedRevisions.length, 1);

      textB = applyOp(textB, otB.applyRemote(rejoinRes.missedRevisions[0].op, 3));
      assert.equal(textB, 'ALICE Base Document BOB!');

      // Revision history & time-travel restore back to revision 0
      const restoreBroadcastP = waitForEvent(
        bobSocket,
        'doc:op',
        (m) => m.docId === docId && m.revision === 4
      );
      const restoreRes = await apiFetch(`/documents/${docId}/restore`, aliceToken, {
        method: 'POST',
        body: JSON.stringify({ targetRevision: 0 })
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.body.content, 'Base Document');
      const restoreMsg = await restoreBroadcastP;
      textB = applyOp(textB, otB.applyRemote(restoreMsg.op, restoreMsg.revision));
      assert.equal(textB, 'Base Document');
    } finally {
      aliceSocket.disconnect();
      bobSocket.disconnect();
    }
  });
});
