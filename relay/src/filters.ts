export interface Nip01Filter {
  ids?: string[];
  authors?: string[];
  kinds?: number[];
  since?: number;
  until?: number;
  limit?: number;
  [key: string]: unknown; // #e, #p, #t etc.
}

/**
 * Build a SQL query from an array of NIP-01 filters.
 * Multiple filters are OR'd together.
 * Tag filters (#e, #p, #t, etc.) use EXISTS subqueries.
 */
export function buildFilterQuery(
  filters: Nip01Filter[]
): { sql: string; params: unknown[] } {
  if (filters.length === 0) {
    return {
      sql: "SELECT * FROM events ORDER BY created_at DESC LIMIT 100",
      params: [],
    };
  }

  const clauses: string[] = [];
  const params: unknown[] = [];

  for (const filter of filters) {
    const conditions: string[] = [];

    // ids — prefix match
    if (filter.ids && filter.ids.length > 0) {
      if (filter.ids.length === 1) {
        conditions.push("(e.id = ? OR e.id LIKE ?)");
        params.push(filter.ids[0], filter.ids[0] + "%");
      } else {
        const placeholders = filter.ids
          .map(() => "(e.id = ? OR e.id LIKE ?)")
          .join(" OR ");
        conditions.push(`(${placeholders})`);
        for (const id of filter.ids) {
          params.push(id, id + "%");
        }
      }
    }

    // authors — prefix match
    if (filter.authors && filter.authors.length > 0) {
      if (filter.authors.length === 1) {
        conditions.push("(e.pubkey = ? OR e.pubkey LIKE ?)");
        params.push(filter.authors[0], filter.authors[0] + "%");
      } else {
        const placeholders = filter.authors
          .map(() => "(e.pubkey = ? OR e.pubkey LIKE ?)")
          .join(" OR ");
        conditions.push(`(${placeholders})`);
        for (const author of filter.authors) {
          params.push(author, author + "%");
        }
      }
    }

    // kinds
    if (filter.kinds && filter.kinds.length > 0) {
      const placeholders = filter.kinds.map(() => "?").join(", ");
      conditions.push(`e.kind IN (${placeholders})`);
      params.push(...filter.kinds);
    }

    // since
    if (filter.since !== undefined) {
      conditions.push("e.created_at >= ?");
      params.push(filter.since);
    }

    // until
    if (filter.until !== undefined) {
      conditions.push("e.created_at <= ?");
      params.push(filter.until);
    }

    // Tag filters: #e, #p, #t, etc.
    for (const [key, value] of Object.entries(filter)) {
      if (!key.startsWith("#") || key.length !== 2) continue;
      if (!Array.isArray(value) || value.length === 0) continue;

      const tagName = key[1]; // e.g. "e" from "#e"
      const placeholders = value.map(() => "?").join(", ");
      conditions.push(
        `EXISTS (SELECT 1 FROM event_tags t WHERE t.event_id = e.id AND t.tag_name = ? AND t.tag_value IN (${placeholders}))`
      );
      params.push(tagName, ...value);
    }

    if (conditions.length > 0) {
      clauses.push(`(${conditions.join(" AND ")})`);
    }
  }

  const where =
    clauses.length > 0 ? `WHERE ${clauses.join(" OR ")}` : "";

  // Extract limit from filters (use the max limit, capped at 100)
  let limit = 100;
  for (const filter of filters) {
    if (filter.limit !== undefined && filter.limit < limit) {
      limit = filter.limit;
    }
  }

  const sql = `SELECT e.* FROM events e ${where} ORDER BY e.created_at DESC LIMIT ?`;
  params.push(limit);

  return { sql, params };
}

/** Check if an event matches a single filter (for real-time broadcast) */
export function eventMatchesFilter(
  event: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][] },
  filter: Nip01Filter
): boolean {
  // ids
  if (filter.ids && filter.ids.length > 0) {
    if (!filter.ids.some((id) => event.id === id || event.id.startsWith(id)))
      return false;
  }

  // authors
  if (filter.authors && filter.authors.length > 0) {
    if (
      !filter.authors.some(
        (a) => event.pubkey === a || event.pubkey.startsWith(a)
      )
    )
      return false;
  }

  // kinds
  if (filter.kinds && filter.kinds.length > 0) {
    if (!filter.kinds.includes(event.kind)) return false;
  }

  // since
  if (filter.since !== undefined && event.created_at < filter.since)
    return false;

  // until
  if (filter.until !== undefined && event.created_at > filter.until)
    return false;

  // Tag filters
  for (const [key, value] of Object.entries(filter)) {
    if (!key.startsWith("#") || key.length !== 2) continue;
    if (!Array.isArray(value) || value.length === 0) continue;

    const tagName = key[1];
    const eventTagValues = event.tags
      .filter((t) => t[0] === tagName && t.length > 1)
      .map((t) => t[1]);

    if (!value.some((v) => eventTagValues.includes(v))) return false;
  }

  return true;
}

/** Check if an event matches ANY of an array of filters */
export function eventMatchesAny(
  event: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][] },
  filters: Nip01Filter[]
): boolean {
  return filters.some((f) => eventMatchesFilter(event, f));
}
