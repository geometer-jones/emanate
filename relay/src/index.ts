import { createServer as createNodeServer } from "node:http";
import { serve } from "@hono/node-server";
import { initDatabase } from "./database.js";
import { createRelayServer } from "./server.js";
import { createAdminApp } from "./admin.js";

const PORT = Number(process.env.PORT ?? 3000);
const DB_PATH = process.env.DB_PATH ?? "./data/relay.db";
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

const db = initDatabase(DB_PATH);
const adminApp = createAdminApp(db, ADMIN_TOKEN);

serve({
  fetch: adminApp.fetch,
  port: PORT,
  createServer: ((handler: unknown) => {
    const server = createNodeServer(handler as Parameters<typeof createNodeServer>[0]);
    createRelayServer(server, db);
    return server;
  }) as unknown as typeof createNodeServer,
  overrideGlobalObjects: false,
});

console.log(`Emanate relay running on ws://localhost:${PORT}`);
console.log(`Admin API at http://localhost:${PORT}/admin/stats`);
console.log(`Database: ${DB_PATH}`);
if (ADMIN_TOKEN) {
  console.log("Admin auth: enabled");
}

function shutdown() {
  console.log("\nShutting down...");
  db.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
