import { Hono } from "hono";
import type Database from "better-sqlite3";
import {
  getStats,
  getEventById,
  getFullEvent,
  getTagsForEvent,
  deleteEvent,
  markPublished,
  getUnpublishedEvents,
  queryEventsRaw,
} from "./database.js";

export function createAdminApp(db: Database.Database, adminToken?: string) {
  const app = new Hono();

  // Auth middleware
  app.use("*", async (c, next) => {
    if (!adminToken) return next();
    const auth = c.req.header("Authorization");
    if (auth === `Bearer ${adminToken}`) return next();
    return c.json({ error: "unauthorized" }, 401);
  });

  // Stats
  app.get("/admin/stats", (c) => {
    return c.json(getStats(db));
  });

  // List events with query params
  app.get("/admin/events", (c) => {
    const kind = c.req.query("kind");
    const pubkey = c.req.query("pubkey");
    const unpublished = c.req.query("unpublished");
    const page = Number(c.req.query("page") ?? "1");
    const perPage = Number(c.req.query("per_page") ?? "50");

    let sql = "SELECT * FROM events";
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (kind) {
      conditions.push("kind = ?");
      params.push(Number(kind));
    }
    if (pubkey) {
      conditions.push("pubkey = ?");
      params.push(pubkey);
    }
    if (unpublished === "true") {
      conditions.push("is_published = 0");
    }

    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }

    sql += " ORDER BY created_at DESC LIMIT ? OFFSET ?";
    params.push(perPage, (page - 1) * perPage);

    const events = queryEventsRaw(db, sql, params);
    return c.json({ events, page, per_page: perPage });
  });

  // Get single event with tags
  app.get("/admin/events/:id", (c) => {
    const id = c.req.param("id");
    const event = getFullEvent(db, id);
    if (!event) return c.json({ error: "not found" }, 404);
    return c.json(event);
  });

  // Delete event
  app.delete("/admin/events/:id", (c) => {
    const id = c.req.param("id");
    const deleted = deleteEvent(db, id);
    if (!deleted) return c.json({ error: "not found" }, 404);
    return c.json({ ok: true });
  });

  // Mark event as published
  app.post("/admin/events/:id/publish", (c) => {
    const id = c.req.param("id");
    const updated = markPublished(db, id);
    if (!updated) return c.json({ error: "not found" }, 404);
    return c.json({ ok: true });
  });

  // List unpublished events
  app.get("/admin/events/unpublished", (c) => {
    const events = getUnpublishedEvents(db);
    return c.json({ events });
  });

  return app;
}
