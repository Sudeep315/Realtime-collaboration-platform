import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OTClient,
  applyOp,
  compose,
  diffToOp,
  invertOp,
  normalizeOp,
  transform,
  transformIndex,
  transformSelection
} from '../src/shared/ot.js';

function createRng(seed = 42) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function randomString(rng, len) {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789 \n';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars[Math.floor(rng() * chars.length)];
  }
  return out;
}

function randomOp(rng, doc) {
  const ops = [];
  let idx = 0;
  while (idx < doc.length) {
    const r = rng();
    if (r < 0.35) {
      const n = 1 + Math.floor(rng() * Math.min(5, doc.length - idx));
      ops.push({ retain: n });
      idx += n;
    } else if (r < 0.7) {
      const n = 1 + Math.floor(rng() * Math.min(4, doc.length - idx));
      ops.push({ delete: n });
      idx += n;
    } else {
      ops.push({ insert: randomString(rng, 1 + Math.floor(rng() * 4)) });
    }
  }
  if (rng() < 0.5) {
    ops.push({ insert: randomString(rng, 1 + Math.floor(rng() * 3)) });
  }
  return normalizeOp(ops);
}

describe('Operational Transformation (OT) Engine', () => {
  it('applies retain, insert, and delete canonically', () => {
    const doc = 'Hello world';
    const op = [{ retain: 5 }, { insert: ' brave' }, { retain: 1 }, { delete: 5 }, { insert: 'SyncPulse' }];
    const next = applyOp(doc, op);
    assert.equal(next, 'Hello brave SyncPulse');
  });

  it('inverts operations accurately', () => {
    const doc = 'Distributed systems rock!';
    const op = diffToOp(doc, 'Real-time systems scale!');
    const next = applyOp(doc, op);
    assert.equal(next, 'Real-time systems scale!');
    const inv = invertOp(op, doc);
    assert.equal(applyOp(next, inv), doc);
  });

  it('computes cursor-aware diffToOp on repeated characters', () => {
    const oldText = 'aaaa';
    const newText = 'aaaaa';
    // Typing 'a' at index 1 puts cursor at 2
    const op = diffToOp(oldText, newText, 2);
    assert.deepEqual(op, [{ retain: 1 }, { insert: 'a' }, { retain: 3 }]);
    assert.equal(applyOp(oldText, op), newText);
  });

  it('transforms cursor indices for own vs remote inserts and deletions', () => {
    const op = [{ retain: 5 }, { insert: ' dear' }, { retain: 6 }];
    assert.equal(transformIndex(5, op, false), 5);
    assert.equal(transformIndex(5, op, true), 10);
    assert.equal(transformIndex(8, op, false), 13);

    const delOp = [{ retain: 2 }, { delete: 4 }, { retain: 4 }];
    assert.deepEqual(transformSelection({ start: 3, end: 8 }, delOp, false), {
      start: 2,
      end: 4
    });
  });

  it('satisfies compose associativity across 200 random operation pairs', () => {
    const rng = createRng(1337);
    for (let i = 0; i < 200; i++) {
      const doc = randomString(rng, Math.floor(rng() * 30));
      const opA = randomOp(rng, doc);
      const mid = applyOp(doc, opA);
      const opB = randomOp(rng, mid);
      const composed = compose(opA, opB);
      assert.equal(applyOp(doc, composed), applyOp(mid, opB));
    }
  });

  it('satisfies TP1 convergence across 300 random concurrent operations', () => {
    const rng = createRng(9001);
    for (let i = 0; i < 300; i++) {
      const doc = randomString(rng, Math.floor(rng() * 35));
      const opA = randomOp(rng, doc);
      const opB = randomOp(rng, doc);
      const [opAPrime, opBPrime] = transform(opA, opB);

      const resA = applyOp(applyOp(doc, opA), opBPrime);
      const resB = applyOp(applyOp(doc, opB), opAPrime);
      assert.equal(resA, resB, `TP1 failed on iteration ${i}`);
    }
  });

  it('converges 2 OTClient state machines with buffered offline edits', () => {
    let serverDoc = 'initial text';
    let serverRev = 0;
    const serverOps = [];

    const clientA = new OTClient(0);
    let docA = serverDoc;
    const clientB = new OTClient(0);
    let docB = serverDoc;

    // Client A makes two local edits before receiving acks
    const a1 = diffToOp(docA, 'initial ALPHA text');
    docA = applyOp(docA, a1);
    const sendA1 = clientA.applyLocal(a1);
    assert.equal(clientA.stateName, 'awaitingConfirm');

    const a2 = diffToOp(docA, 'initial ALPHA+BETA text');
    docA = applyOp(docA, a2);
    const sendA2 = clientA.applyLocal(a2);
    assert.equal(sendA2, null);
    assert.equal(clientA.stateName, 'awaitingWithBuffer');

    // Client B concurrently edits at the start and end
    const b1 = diffToOp(docB, 'START initial text');
    docB = applyOp(docB, b1);
    const sendB1 = clientB.applyLocal(b1);

    // Server processes B1 first
    serverRev++;
    serverDoc = applyOp(serverDoc, sendB1.op);
    serverOps.push({ rev: serverRev, op: sendB1.op });

    // Client B gets ack, Client A gets remote B1
    clientB.serverAck(serverRev);
    const b1ForA = clientA.applyRemote(sendB1.op, serverRev);
    docA = applyOp(docA, b1ForA);

    // Server receives A1 (based on rev 0, needs transform against rev 1)
    let transformedA1 = sendA1.op;
    for (const sOp of serverOps.slice(sendA1.revision)) {
      [, transformedA1] = transform(sOp.op, transformedA1);
    }
    serverRev++;
    serverDoc = applyOp(serverDoc, transformedA1);
    serverOps.push({ rev: serverRev, op: transformedA1 });

    // A gets ack (promotes buffered A2) and B gets remote A1
    const nextFromA = clientA.serverAck(serverRev);
    assert.ok(nextFromA);
    const a1ForB = clientB.applyRemote(transformedA1, serverRev);
    docB = applyOp(docB, a1ForB);

    // Server receives promoted A2 (based on rev 2)
    serverRev++;
    serverDoc = applyOp(serverDoc, nextFromA.op);
    clientA.serverAck(serverRev);
    const a2ForB = clientB.applyRemote(nextFromA.op, serverRev);
    docB = applyOp(docB, a2ForB);

    assert.equal(docA, serverDoc);
    assert.equal(docB, serverDoc);
    assert.equal(clientA.stateName, 'synchronized');
    assert.equal(clientB.stateName, 'synchronized');
  });
});
