import type { Server } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import type Database from "better-sqlite3";
import {
  type NostrEvent,
  insertEvent,
  getFullEvent,
  queryEventsRaw,
} from "./database.js";
import {
  type Nip01Filter,
  buildFilterQuery,
  eventMatchesAny,
} from "./filters.js";

interface Subscription {
  id: string;
  filters: Nip01Filter[];
}

interface ClientState {
  ws: WebSocket;
  subscriptions: Map<string, Subscription>;
}

function isNostrEvent(obj: unknown): obj is NostrEvent {
  if (typeof obj !== "object" || obj === null) return false;
  const e = obj as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.pubkey === "string" &&
    typeof e.created_at === "number" &&
    typeof e.kind === "number" &&
    Array.isArray(e.tags) &&
    typeof e.content === "string" &&
    typeof e.sig === "string"
  );
}

export function createRelayServer(
  httpServer: Server,
  db: Database.Database
): WebSocketServer {
  const wss = new WebSocketServer({ server: httpServer });
  const clients = new Map<WebSocket, ClientState>();

  wss.on("connection", (ws) => {
    const state: ClientState = { ws, subscriptions: new Map() };
    clients.set(ws, state);

    ws.on("message", (data) => {
      let msg: unknown[];
      try {
        msg = JSON.parse(data.toString());
      } catch {
        ws.send(JSON.stringify(["NOTICE", "invalid JSON"]));
        return;
      }

      if (!Array.isArray(msg) || msg.length === 0) {
        ws.send(JSON.stringify(["NOTICE", "empty message"]));
        return;
      }

      const [type] = msg;

      switch (type) {
        case "EVENT":
          handleEvent(ws, db, clients, state, msg[1]);
          break;
        case "REQ":
          handleReq(ws, db, state, msg[1], msg.slice(2));
          break;
        case "CLOSE":
          handleClose(ws, state, msg[1]);
          break;
        default:
          ws.send(JSON.stringify(["NOTICE", `unknown command: ${type}`]));
      }
    });

    ws.on("close", () => {
      clients.delete(ws);
    });

    ws.send(JSON.stringify(["NOTICE", "connected to emanate relay"]));
  });

  return wss;
}

function handleEvent(
  ws: WebSocket,
  db: Database.Database,
  clients: Map<WebSocket, ClientState>,
  state: ClientState,
  eventData: unknown
) {
  if (!isNostrEvent(eventData)) {
    ws.send(
      JSON.stringify(["OK", (eventData as Record<string, unknown>)?.id ?? "", false, "invalid event"])
    );
    return;
  }

  const event = eventData as NostrEvent;
  const inserted = insertEvent(db, event);

  ws.send(
    JSON.stringify(["OK", event.id, true, inserted ? "" : "duplicate: event already exists"])
  );

  if (inserted) {
    // Broadcast to matching subscriptions across all clients
    for (const [clientWs, clientState] of clients) {
      if (clientWs.readyState !== WebSocket.OPEN) continue;
      if (clientWs === ws) continue; // sender already got OK

      for (const sub of clientState.subscriptions.values()) {
        if (eventMatchesAny(event, sub.filters)) {
          clientWs.send(JSON.stringify(["EVENT", sub.id, event]));
        }
      }
    }
  }
}

function handleReq(
  ws: WebSocket,
  db: Database.Database,
  state: ClientState,
  subId: unknown,
  filterData: unknown[]
) {
  if (typeof subId !== "string") {
    ws.send(JSON.stringify(["NOTICE", "invalid subscription id"]));
    return;
  }

  const filters: Nip01Filter[] = [];
  for (const f of filterData) {
    if (typeof f === "object" && f !== null) {
      filters.push(f as Nip01Filter);
    }
  }

  // Store subscription
  state.subscriptions.set(subId, { id: subId, filters });

  // Query matching events
  const { sql, params } = buildFilterQuery(filters);
  const rows = queryEventsRaw(db, sql, params);

  // Send events in chronological order (oldest first per NIP-01)
  const sorted = rows.sort((a, b) => a.created_at - b.created_at);
  for (const row of sorted) {
    const fullEvent = getFullEvent(db, row.id);
    if (fullEvent) {
      ws.send(JSON.stringify(["EVENT", subId, fullEvent]));
    }
  }

  // Send EOSE
  ws.send(JSON.stringify(["EOSE", subId]));
}

function handleClose(
  _ws: WebSocket,
  state: ClientState,
  subId: unknown
) {
  if (typeof subId === "string") {
    state.subscriptions.delete(subId);
  }
}
