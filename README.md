# SyncPulse — Real-Time Collaboration Platform (RTCP)

A full-stack **Real-Time Collaboration Platform** built with **Node.js**, **Express**, **Socket.IO**, **SQLite (`node:sqlite`)**, and a custom **isomorphic Operational Transformation (OT)** engine.

Designed from first principles for simultaneous multi-user editing, deterministic conflict resolution, live cursor & presence synchronization, granular document permissions, and real-time notifications.

---

## Key Features

- **Simultaneous Multi-User Editing**: Zero-latency local edits with live synchronized Markdown preview (`Split` / `Edit` / `Preview` modes).
- **Deterministic Conflict Resolution (Operational Transformation)**:
  - Isomorphic OT engine (`src/shared/ot.js`) shared across server, browser, and tests.
  - Canonical `{ retain, insert, delete }` operations with `compose`, `transform` (TP1 convergence), `invertOp`, and cursor-aware `diffToOp`.
  - 3-state client protocol (`synchronized` -> `awaitingConfirm` -> `awaitingWithBuffer`) with idempotent `clientOpId` retries.
  - Live **OT Engine Telemetry** inspector & **Simulate Offline** toggle to test queued offline edits and conflict merging directly in the UI.
- **Live Cursors & Room Presence**: Real-time collaborator avatars, active selections, and floating name carets transformed through concurrent operations.
- **WebSockets + Connection Recovery**: Socket.IO v4 rooms (`doc:<id>` and `user:<id>`), JWT handshake authentication, RTT latency indicator, and delta revision replay on reconnect.
- **Shared Documents & RBAC Permissions**:
  - Four roles enforced on both REST API and Socket.IO handlers: `owner`, `editor`, `commenter`, and `viewer`.
  - Direct member invites, live role updates/revocations (with instant socket room eviction), and configurable shareable invite links (`none`, `viewer`, `commenter`, `editor`) with token rotation.
- **Real-Time Comments, `@mentions` & Notifications**:
  - Anchored comment threads with resolve/reopen status.
  - Persistent + WebSocket-pushed notification center for shares, role changes, `@username` mentions, comments, and revision restores.
- **Revision History & Time-Travel Restore**: Inspect reconstructed snapshots at any revision and restore safely via a new OT diff operation.

---

## Architecture

```
+-------------------------------------------------------------------+
|                     Browser Studio (src/public)                   |
|  Editor + Mirror Cursor Overlay | OTClient (src/shared/ot.js)     |
|  Live Markdown Preview | Comments & OT Telemetry | Notifications  |
+------------------------------+------------------------------------+
                               | HTTP REST + Socket.IO WebSockets
                               v
+-------------------------------------------------------------------+
|                  Node.js Server (src/server)                      |
|  Express API (routes.js)  <-->  Socket.IO Hub (realtime.js)       |
|             \                      /                              |
|              v                    v                               |
|        Server OT Coordinator (otService.js + shared/ot.js)        |
|                              |                                    |
|                              v                                    |
|              SQLite Persistence (db.js via node:sqlite)           |
+-------------------------------------------------------------------+
```

---

## Quick Start

### Prerequisites

- **Node.js v22.5+** (tested on Node v26.13.0 — uses built-in `node:sqlite` and `node:test`, zero C++ build tools required)

### Install & Run

```bash
npm install
npm start
```

Open `http://127.0.0.1:3000` in two browser tabs!

### Demo Accounts

The database seeds three demo accounts automatically on first run (password: `password123`):

| Username | Display Name | Password |
| :--- | :--- | :--- |
| `alice` | Alice Chen | `password123` |
| `bob` | Bob Patel | `password123` |
| `charlie` | Charlie Vance | `password123` |

> **Tip:** Auth tokens are stored per-tab in `sessionStorage`, so you can sign in as **Alice** in Tab 1 and **Bob** in Tab 2 within the same browser to test simultaneous editing, live cursors, permissions, and notifications side-by-side.

---

## Running Tests

```bash
npm test
```

The test suite (`tests/ot.test.js` & `tests/realtime.integration.test.js`) covers:
- Canonical `applyOp`, `invertOp`, `diffToOp`, `transformIndex`, and `transformSelection`
- 200 randomized `compose` associativity fuzz pairs
- 300 randomized TP1 `transform` convergence fuzz pairs
- 3-state `OTClient` offline buffering & convergence
- Socket.IO JWT handshake rejection
- RBAC enforcement (`owner`, `editor`, `commenter`, `viewer`), share links, live room eviction, and `@mention` notifications
- Simultaneous WebSocket edits, idempotent `clientOpId` retry, reconnect delta replay, and revision restore

---

## Project Structure

```text
├── src/
│   ├── shared/
│   │   └── ot.js                # Isomorphic OT engine & OTClient state machine
│   ├── server/
│   │   ├── index.js             # HTTP server entrypoint
│   │   ├── app.js               # Express + Socket.IO app factory
│   │   ├── auth.js              # scrypt password hashing & HMAC-SHA256 JWT tokens
│   │   ├── db.js                # SQLite schema, queries & idempotent demo seeding
│   │   ├── otService.js         # Server OT revision transformer & snapshot reconstruction
│   │   ├── realtime.js          # Socket.IO rooms, presence, cursor & op handlers
│   │   └── routes.js            # REST API (auth, docs, permissions, comments, history, notifications)
│   └── public/
│       ├── index.html           # Studio SPA shell
│       ├── styles.css           # Dark workspace styling & cursor overlay layout
│       └── app.js               # Frontend OT client, mirror cursors, preview & UI state
├── tests/
│   ├── ot.test.js               # OT unit & property-based fuzz tests
│   └── realtime.integration.test.js # Full HTTP + Socket.IO integration tests
├── .env.example
├── .gitignore
├── LICENSE
└── package.json
```

---

## Environment Variables

Copy `.env.example` to `.env` (optional for local development):

```env
PORT=3000
HOST=127.0.0.1
SESSION_SECRET=change-this-to-a-long-random-secret-in-production
DB_PATH=./data/rtcp.db
```
