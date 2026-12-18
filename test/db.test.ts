/**
 * Data-access (src/db) tests.
 *
 * These run under the default (Node) vitest pool. To exercise the REAL
 * parameterized SQL the implementation emits — and to prove it is injection
 * safe — we back a tiny D1-compatible adapter with Node's built-in SQLite
 * engine (`node:sqlite`, stable in Node 22+/24+). The adapter mirrors the
 * subset of the D1 API the implementation uses: `prepare().bind().all()/
 * .first()/.run()`. The actual `0001_init.sql` migration is loaded and applied,
 * so column names, indexes and constraints (e.g. the UNIQUE idempotency key)
 * match production.
 *
 * `node:sqlite` is loaded via `createRequire` (not a top-level `import`) so the
 * vite transform pipeline never tries to resolve the bare `sqlite` specifier.
 *
 * Why not @cloudflare/vitest-pool-workers here? That pool needs TEST_MIGRATIONS
 * wired into the workers vitest config and a built web/dist — out of this
 * module's touch scope. node:sqlite gives the same real-SQL guarantees with
 * zero new deps and zero config changes.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  getThreads,
  getThread,
  getMessage,
  canUserReadThread,
  searchMessages,
  insertInboundMessage,
  insertOutboundMessage,
  upsertThread,
  claimThread,
  insertSendLog,
  updateSendLogStatus,
  getSendLog,
  insertAudit,
  getAuditLog,
  getMailboxByAddress,
  getMailboxesForUser,
  getSendableMailboxes,
  getThreadsVisible,
  getVisibleThreadsForUser,
  getThreadsForOwner,
  searchMessagesForOwner,
  getSentItems,
  getSentItemsForUser,
  type OutboundMessageInput,
} from "../src/db";
import type { Env, ParsedInbound, EmailAddress } from "../src/types";

// ─────────────────────────────────────────────────────────────────────────────
// node:sqlite (loaded without going through vite's transform)
// ─────────────────────────────────────────────────────────────────────────────

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}
interface SqliteModule {
  DatabaseSync: new (path: string) => SqliteDatabase;
}

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as SqliteModule;

// ─────────────────────────────────────────────────────────────────────────────
// Minimal D1 adapter over node:sqlite (test-only).
// ─────────────────────────────────────────────────────────────────────────────

function makeD1(db: SqliteDatabase): D1Database {
  const prepare = (sql: string): D1PreparedStatement => {
    const stmt = db.prepare(sql);
    let bound: unknown[] = [];

    // Only the surface the implementation actually uses. The object is cast to
    // D1PreparedStatement through `unknown` so the full (e.g. overloaded `raw`)
    // signature isn't required — those paths are never hit in src/db.
    const api = {
      bind(...values: unknown[]) {
        bound = values.map((v) => (v === undefined ? null : v));
        return api as unknown as D1PreparedStatement;
      },
      async all<T = unknown>(): Promise<D1Result<T>> {
        const results = stmt.all(...bound) as T[];
        return { results, success: true, meta: {} } as unknown as D1Result<T>;
      },
      async first<T = unknown>(): Promise<T | null> {
        const row = stmt.get(...bound) as T | undefined;
        return row ?? null;
      },
      async run<T = unknown>(): Promise<D1Result<T>> {
        const info = stmt.run(...bound);
        return {
          results: [],
          success: true,
          meta: {
            changes: Number(info.changes),
            last_row_id: Number(info.lastInsertRowid),
          },
        } as unknown as D1Result<T>;
      },
    };
    return api as unknown as D1PreparedStatement;
  };

  return {
    prepare,
    async exec(sql: string) {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

function migrationSql(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sql = [
    "0001_init.sql",
    "0002_user_role.sql",
    "0003_mailboxes_address_unique.sql",
    "0004_shared_mailboxes.sql",
    "0005_send_log_mailbox.sql",
    "0006_mailbox_aliases.sql",
  ]
    .map((name) => readFileSync(join(here, "..", "migrations", name), "utf8"))
    .join("\n");
  // `references` is a reserved word. D1's SQLite build accepts it bare in a
  // column definition, but the stricter `node:sqlite` build requires it quoted.
  // Quote only the DDL declaration; every runtime query already uses the quoted
  // identifier, so this keeps the test faithful to the real schema.
  return sql.replace(
    /^(\s*)references(\s+TEXT\b)/m,
    '$1"references"$2',
  );
}

function makeEnv(): Env {
  const db = new DatabaseSync(":memory:");
  db.exec(migrationSql());
  return { DB: makeD1(db) } as unknown as Env;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const addr = (address: string, name?: string): EmailAddress =>
  name ? { address, name } : { address };

async function seedMailbox(
  env: Env,
  id: string,
  address: string,
  ownerId: string | null = null,
  kind: "personal" | "shared" = "personal",
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO mailboxes (id, address, display_name, owner_id, kind, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, address, null, ownerId, kind, now, now)
    .run();
}

async function seedUser(
  env: Env,
  id: string,
  email: string,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(id, email, null, now, now)
    .run();
}

async function seedSharedVisibilityFixture(env: Env): Promise<void> {
  await seedUser(env, "u-kee", "kee@movo.com.my");
  await seedUser(env, "u-priss", "priss@movo.com.my");
  await seedMailbox(env, "mb-shared", "hello@movo.com.my", null, "shared");

  await insertInboundMessage(
    env,
    makeInbound({
      mailboxAddress: "hello@movo.com.my",
      messageId: "<shared-unassigned@x>",
      subject: "Unassigned",
      date: 1_700_000_000_000,
    }),
  );
  await insertInboundMessage(
    env,
    makeInbound({
      mailboxAddress: "hello@movo.com.my",
      messageId: "<shared-kee@x>",
      subject: "Kee claimed",
      date: 1_700_000_100_000,
    }),
  );
  await insertInboundMessage(
    env,
    makeInbound({
      mailboxAddress: "hello@movo.com.my",
      messageId: "<shared-priss@x>",
      subject: "Priss claimed",
      date: 1_700_000_200_000,
    }),
  );

  const allShared = await getThreads(env, "mb-shared");
  const threadIdBySubject = new Map(allShared.map((t) => [t.subject, t.id]));
  await env.DB.prepare(`UPDATE threads SET assignee_id = ? WHERE id = ?`)
    .bind("u-kee", threadIdBySubject.get("Kee claimed"))
    .run();
  await env.DB.prepare(`UPDATE threads SET assignee_id = ? WHERE id = ?`)
    .bind("u-priss", threadIdBySubject.get("Priss claimed"))
    .run();
}

function makeInbound(overrides: Partial<ParsedInbound> = {}): ParsedInbound {
  const base: ParsedInbound = {
    mailboxAddress: "support@movo.com.my",
    messageId: "<msg-1@example.com>",
    inReplyTo: null,
    references: [],
    from: addr("alice@example.com", "Alice"),
    to: [addr("support@movo.com.my")],
    cc: [],
    bcc: [],
    subject: "Order question",
    text: "Where is my order?",
    html: "<p>Where is my order?</p>",
    snippet: "Where is my order?",
    date: 1_700_000_000_000,
    attachments: [],
    raw: new TextEncoder().encode("raw-eml-bytes").buffer,
  };
  return { ...base, ...overrides };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe("db (real SQL via node:sqlite)", () => {
  let env: Env;

  beforeEach(async () => {
    env = makeEnv();
    await seedMailbox(env, "mb-1", "support@movo.com.my");
  });

  describe("getMailboxByAddress", () => {
    it("resolves a seeded mailbox by address", async () => {
      const mb = await getMailboxByAddress(env, "support@movo.com.my");
      expect(mb).not.toBeNull();
      expect(mb?.id).toBe("mb-1");
      expect(mb?.address).toBe("support@movo.com.my");
    });

    it("returns null for an unknown address", async () => {
      expect(await getMailboxByAddress(env, "nope@movo.com.my")).toBeNull();
    });

    it("treats a quote-injection string as a literal (no match)", async () => {
      const mb = await getMailboxByAddress(env, "x' OR '1'='1");
      expect(mb).toBeNull();
    });
  });

  describe("getMailboxesForUser", () => {
    it("returns only the mailboxes owned by the user", async () => {
      await seedUser(env, "u-alice", "alice@movo.com.my");
      await seedUser(env, "u-bob", "bob@movo.com.my");
      await seedMailbox(env, "mb-alice-1", "alice@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-alice-2", "team@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-bob", "bob@movo.com.my", "u-bob");

      const mailboxes = await getMailboxesForUser(env, "alice@movo.com.my");
      expect(mailboxes).toHaveLength(2);
      expect(mailboxes.map((m) => m.id).sort()).toEqual([
        "mb-alice-1",
        "mb-alice-2",
      ]);
    });

    it("returns [] for a user that owns no mailboxes", async () => {
      await seedUser(env, "u-carol", "carol@movo.com.my");
      expect(await getMailboxesForUser(env, "carol@movo.com.my")).toHaveLength(
        0,
      );
    });

    it("returns [] for an unknown user (injection-safe)", async () => {
      expect(
        await getMailboxesForUser(env, "ghost' OR '1'='1"),
      ).toHaveLength(0);
    });
  });

  describe("getSendableMailboxes", () => {
    it("returns owned personal mailboxes plus all shared mailboxes", async () => {
      await seedUser(env, "u-kee", "kee@movo.com.my");
      await seedUser(env, "u-priss", "priss@movo.com.my");
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await seedMailbox(env, "mb-priss", "priss@movo.com.my", "u-priss");
      await seedMailbox(env, "mb-hello", "hello@movo.com.my", null, "shared");
      await seedMailbox(env, "mb-service", "service@movo.com.my", null, "shared");

      const mailboxes = await getSendableMailboxes(env, {
        sub: "access-sub",
        email: "kee@movo.com.my",
      });

      expect(mailboxes.map((m) => m.address)).toEqual([
        "hello@movo.com.my",
        "kee@movo.com.my",
        "service@movo.com.my",
      ]);
      expect(mailboxes.map((m) => m.kind)).toEqual([
        "shared",
        "personal",
        "shared",
      ]);
    });

    it("does not pollute getMailboxesForUser with shared mailboxes", async () => {
      await seedUser(env, "u-kee", "kee@movo.com.my");
      await seedUser(env, "u-priss", "priss@movo.com.my");
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await seedMailbox(env, "mb-priss", "priss@movo.com.my", "u-priss");
      await seedMailbox(env, "mb-hello", "hello@movo.com.my", null, "shared");
      await seedMailbox(env, "mb-service", "service@movo.com.my", null, "shared");

      const mailboxes = await getMailboxesForUser(env, "kee@movo.com.my");

      expect(mailboxes.map((m) => m.address)).toEqual(["kee@movo.com.my"]);
      expect(mailboxes[0]?.kind).toBe("personal");
    });
  });

  describe("getThreadsForOwner (unified inbox)", () => {
    it("merges threads across every owned mailbox, newest first, scoped to the owner", async () => {
      await seedUser(env, "u-alice", "alice@gmail.com");
      await seedUser(env, "u-bob", "bob@gmail.com");
      await seedMailbox(env, "mb-a1", "sales@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-a2", "ops@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-b1", "ceo@movo.com.my", "u-bob");

      // One thread in each of Alice's two mailboxes (support is newer) + one in
      // Bob's mailbox that must never appear for Alice.
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "sales@movo.com.my",
          messageId: "<a1@x>",
          subject: "Sales lead",
          date: 1_700_000_000_000,
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "ops@movo.com.my",
          messageId: "<a2@x>",
          subject: "Support ticket",
          date: 1_700_000_500_000,
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "ceo@movo.com.my",
          messageId: "<b1@x>",
          subject: "Bob private",
          date: 1_700_000_900_000,
        }),
      );

      const threads = await getThreadsForOwner(env, "alice@gmail.com");
      expect(threads).toHaveLength(2);
      // Newest activity first (support before sales); Bob's thread excluded.
      expect(threads.map((t) => t.subject)).toEqual([
        "Support ticket",
        "Sales lead",
      ]);
      expect(threads.map((t) => t.mailbox_id).sort()).toEqual(["mb-a1", "mb-a2"]);
      // Each row carries a real last_message_id for the reading pane.
      expect(threads.every((t) => typeof t.last_message_id === "string")).toBe(
        true,
      );
    });

    it("returns [] for a user that owns no mailboxes (injection-safe)", async () => {
      expect(await getThreadsForOwner(env, "ghost' OR '1'='1")).toHaveLength(0);
    });
  });

  describe("getThreadsVisible", () => {
    it("returns shared mailbox threads assigned to the viewer or unassigned", async () => {
      await seedSharedVisibilityFixture(env);

      const threads = await getThreadsVisible(env, "mb-shared", {
        userId: "u-kee",
        isAdmin: false,
      });

      expect(threads.map((t) => t.subject)).toEqual([
        "Kee claimed",
        "Unassigned",
      ]);
    });

    it("does not show Kee-claimed shared threads to Priss", async () => {
      await seedSharedVisibilityFixture(env);

      const threads = await getThreadsVisible(env, "mb-shared", {
        userId: "u-priss",
        isAdmin: false,
      });

      expect(threads.map((t) => t.subject)).toEqual([
        "Priss claimed",
        "Unassigned",
      ]);
    });

    it("shows unassigned shared threads to both Kee and Priss", async () => {
      await seedSharedVisibilityFixture(env);

      const keeThreads = await getThreadsVisible(env, "mb-shared", {
        userId: "u-kee",
        isAdmin: false,
      });
      const prissThreads = await getThreadsVisible(env, "mb-shared", {
        userId: "u-priss",
        isAdmin: false,
      });

      expect(keeThreads.some((t) => t.subject === "Unassigned")).toBe(true);
      expect(prissThreads.some((t) => t.subject === "Unassigned")).toBe(true);
    });

    it("keeps personal mailbox threads owner-only", async () => {
      await seedUser(env, "u-kee", "kee@movo.com.my");
      await seedUser(env, "u-priss", "priss@movo.com.my");
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "kee@movo.com.my",
          messageId: "<kee-personal@x>",
          subject: "Kee personal",
          date: 1_700_000_000_000,
        }),
      );

      const ownerThreads = await getThreadsVisible(env, "mb-kee", {
        userId: "u-kee",
        isAdmin: false,
      });
      const otherThreads = await getThreadsVisible(env, "mb-kee", {
        userId: "u-priss",
        isAdmin: false,
      });

      expect(ownerThreads.map((t) => t.subject)).toEqual(["Kee personal"]);
      expect(otherThreads).toHaveLength(0);
    });
  });

  describe("getSentItems", () => {
    it("returns visible outbound copies newest first with send status", async () => {
      await seedUser(env, "u-owner", "owner@example.com");
      await env.DB.prepare(`UPDATE mailboxes SET owner_id = ? WHERE id = ?`)
        .bind("u-owner", "mb-1")
        .run();

      const olderId = await insertOutboundMessage(env, {
        id: "out-older",
        mailboxId: "mb-1",
        messageId: "<older@example.com>",
        inReplyTo: null,
        references: null,
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["older@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Older sent",
        text: "Older body",
        html: null,
        snippet: "Older body",
        hasAttachments: false,
        date: 1_700_000_000_000,
      });
      const newerId = await insertOutboundMessage(env, {
        id: "out-newer",
        mailboxId: "mb-1",
        messageId: "<newer@example.com>",
        inReplyTo: null,
        references: null,
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["newer@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Newer sent",
        text: "Newer body",
        html: null,
        snippet: "Newer body",
        hasAttachments: false,
        date: 1_700_000_100_000,
      });
      await insertSendLog(env, {
        messageId: olderId,
        mailboxId: "mb-1",
        idempotencyKey: "sent-older",
        providerId: "provider-older",
        status: "sent",
        toAddresses: ["older@example.com"],
        subject: "Older sent",
        error: null,
      });
      await insertSendLog(env, {
        messageId: newerId,
        mailboxId: "mb-1",
        idempotencyKey: "sent-newer",
        providerId: "provider-newer",
        status: "sent",
        toAddresses: ["newer@example.com"],
        subject: "Newer sent",
        error: null,
      });

      const items = await getSentItems(env, "mb-1", {
        userId: "u-owner",
        isAdmin: false,
      });

      expect(items).toEqual([
        {
          kind: "sent",
          id: newerId,
          mailboxId: "mb-1",
          subject: "Newer sent",
          toAddresses: ["newer@example.com"],
          snippet: "Newer body",
          date: 1_700_000_100_000,
          status: "sent",
          error: null,
        },
        {
          kind: "sent",
          id: olderId,
          mailboxId: "mb-1",
          subject: "Older sent",
          toAddresses: ["older@example.com"],
          snippet: "Older body",
          date: 1_700_000_000_000,
          status: "sent",
          error: null,
        },
      ]);
    });

    it("includes a message-less failed send with its error", async () => {
      await seedMailbox(
        env,
        "mb-failed-shared",
        "shared@movo.com.my",
        null,
        "shared",
      );
      const id = await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-failed-shared",
        idempotencyKey: "failed-shared",
        providerId: null,
        status: "failed",
        toAddresses: ["recipient@example.com"],
        subject: "Could not deliver",
        error: "relay unavailable",
      });

      const items = await getSentItems(env, "mb-failed-shared", {
        userId: null,
        isAdmin: false,
      });

      expect(items).toEqual([
        {
          kind: "failed",
          id,
          mailboxId: "mb-failed-shared",
          subject: "Could not deliver",
          toAddresses: ["recipient@example.com"],
          snippet: null,
          date: expect.any(Number),
          status: "failed",
          error: "relay unavailable",
        },
      ]);
    });

    it("does not duplicate a failed send that already has a message row", async () => {
      await seedUser(env, "u-owner", "owner@example.com");
      await env.DB.prepare(`UPDATE mailboxes SET owner_id = ? WHERE id = ?`)
        .bind("u-owner", "mb-1")
        .run();
      const messageId = await insertOutboundMessage(env, {
        id: "out-backed-failure",
        mailboxId: "mb-1",
        messageId: "<backed-failure@example.com>",
        inReplyTo: null,
        references: null,
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["recipient@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Backed failure",
        text: "The provider rejected this send.",
        html: null,
        snippet: "The provider rejected this send.",
        hasAttachments: false,
        date: 1_700_000_200_000,
      });
      await insertSendLog(env, {
        messageId,
        mailboxId: "mb-1",
        idempotencyKey: "backed-failure",
        providerId: "provider-failure",
        status: "failed",
        toAddresses: ["recipient@example.com"],
        subject: "Backed failure",
        error: "relay rejected",
      });

      const items = await getSentItems(env, "mb-1", {
        userId: "u-owner",
        isAdmin: false,
      });

      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        kind: "sent",
        id: messageId,
        status: "failed",
        error: null,
      });
    });

    it("excludes legacy failed logs whose mailbox id is null", async () => {
      await seedUser(env, "u-owner", "owner@example.com");
      await env.DB.prepare(`UPDATE mailboxes SET owner_id = ? WHERE id = ?`)
        .bind("u-owner", "mb-1")
        .run();
      await env.DB.prepare(
        `INSERT INTO send_log
           (id, message_id, idempotency_key, provider_id, status,
            to_addresses, subject, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          "legacy-failed",
          null,
          "legacy-failed-key",
          null,
          "failed",
          JSON.stringify(["legacy@example.com"]),
          "Legacy failure",
          "old relay error",
          1_700_000_300_000,
          1_700_000_300_000,
        )
        .run();

      const items = await getSentItems(env, "mb-1", {
        userId: "u-owner",
        isAdmin: false,
      });

      expect(items).toHaveLength(0);
    });

    it("matches shared-thread visibility for assigned and unassigned sent mail", async () => {
      await seedSharedVisibilityFixture(env);
      const threads = await getThreads(env, "mb-shared");
      const threadIdBySubject = new Map(
        threads.map((thread) => [thread.subject, thread.id]),
      );
      const messages = [
        { subject: "Kee sent", threadSubject: "Kee claimed", date: 1_700_000_400_000 },
        {
          subject: "Priss sent",
          threadSubject: "Priss claimed",
          date: 1_700_000_300_000,
        },
        {
          subject: "Unassigned sent",
          threadSubject: "Unassigned",
          date: 1_700_000_200_000,
        },
      ];
      for (const message of messages) {
        const messageId = await insertOutboundMessage(env, {
          id: `out-${message.subject.replace(/ /g, "-").toLowerCase()}`,
          threadId: threadIdBySubject.get(message.threadSubject),
          mailboxId: "mb-shared",
          messageId: `<${message.subject.replace(/ /g, "-")}@example.com>`,
          inReplyTo: null,
          references: null,
          fromAddress: "hello@movo.com.my",
          fromName: "Hello",
          toAddresses: ["recipient@example.com"],
          ccAddresses: [],
          bccAddresses: [],
          subject: message.subject,
          text: message.subject,
          html: null,
          snippet: message.subject,
          hasAttachments: false,
          date: message.date,
        });
        await insertSendLog(env, {
          messageId,
          mailboxId: "mb-shared",
          idempotencyKey: `log-${message.subject}`,
          providerId: `provider-${message.subject}`,
          status: "sent",
          toAddresses: ["recipient@example.com"],
          subject: message.subject,
          error: null,
        });
      }

      const kee = await getSentItems(env, "mb-shared", {
        userId: "u-kee",
        isAdmin: false,
      });
      const priss = await getSentItems(env, "mb-shared", {
        userId: "u-priss",
        isAdmin: false,
      });
      const admin = await getSentItems(env, "mb-shared", {
        userId: "u-admin",
        isAdmin: true,
      });

      expect(kee.map((item) => item.subject)).toEqual([
        "Kee sent",
        "Unassigned sent",
      ]);
      expect(priss.map((item) => item.subject)).toEqual([
        "Priss sent",
        "Unassigned sent",
      ]);
      expect(admin.map((item) => item.subject)).toEqual([
        "Kee sent",
        "Priss sent",
        "Unassigned sent",
      ]);
    });

    it("merges only the viewer's visible sent mailboxes for the all view", async () => {
      await seedUser(env, "u-alice", "alice@example.com");
      await seedUser(env, "u-bob", "bob@example.com");
      await seedMailbox(env, "mb-alice-a", "alice-a@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-alice-b", "alice-b@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-bob", "bob@movo.com.my", "u-bob");

      const sent = [
        { id: "all-alice-a", mailboxId: "mb-alice-a", date: 1_700_000_500_000 },
        { id: "all-alice-b", mailboxId: "mb-alice-b", date: 1_700_000_400_000 },
        { id: "all-bob", mailboxId: "mb-bob", date: 1_700_000_600_000 },
      ];
      for (const item of sent) {
        const messageId = await insertOutboundMessage(env, {
          id: item.id,
          mailboxId: item.mailboxId,
          messageId: `<${item.id}@example.com>`,
          inReplyTo: null,
          references: null,
          fromAddress: `${item.mailboxId}@movo.com.my`,
          fromName: null,
          toAddresses: ["recipient@example.com"],
          ccAddresses: [],
          bccAddresses: [],
          subject: item.id,
          text: item.id,
          html: null,
          snippet: item.id,
          hasAttachments: false,
          date: item.date,
        });
        await insertSendLog(env, {
          messageId,
          mailboxId: item.mailboxId,
          idempotencyKey: `log-${item.id}`,
          providerId: `provider-${item.id}`,
          status: "sent",
          toAddresses: ["recipient@example.com"],
          subject: item.id,
          error: null,
        });
      }
      await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-alice-b",
        idempotencyKey: "all-alice-failed",
        providerId: null,
        status: "failed",
        toAddresses: ["failed@example.com"],
        subject: "Alice failed",
        error: "relay failed",
      });

      const items = await getSentItemsForUser(env, {
        userId: "u-alice",
        isAdmin: false,
      });

      expect(items.map((item) => item.mailboxId)).not.toContain("mb-bob");
      expect(items.map((item) => item.id)).toEqual(
        expect.arrayContaining(["all-alice-a", "all-alice-b"]),
      );
      expect(items.some((item) => item.kind === "failed")).toBe(true);
    });
  });

  describe("getVisibleThreadsForUser", () => {
    it("returns owned personal threads plus viewer-assigned and unassigned shared threads", async () => {
      await seedSharedVisibilityFixture(env);
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await seedMailbox(env, "mb-priss", "priss@movo.com.my", "u-priss");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "kee@movo.com.my",
          messageId: "<kee-personal@x>",
          subject: "Kee personal",
          date: 1_700_000_300_000,
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "priss@movo.com.my",
          messageId: "<priss-personal@x>",
          subject: "Priss personal",
          date: 1_700_000_400_000,
        }),
      );

      const threads = await getVisibleThreadsForUser(env, {
        userId: "u-kee",
        isAdmin: false,
      });

      expect(threads.map((t) => t.subject)).toEqual([
        "Kee personal",
        "Kee claimed",
        "Unassigned",
      ]);
    });

    it("returns all shared threads for admin but not other users' personal threads", async () => {
      await seedSharedVisibilityFixture(env);
      await seedUser(env, "u-boss", "boss@movo.com.my");
      await env.DB.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`)
        .bind("u-boss")
        .run();
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await seedMailbox(env, "mb-priss", "priss@movo.com.my", "u-priss");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "kee@movo.com.my",
          messageId: "<kee-personal@x>",
          subject: "Kee personal",
          date: 1_700_000_300_000,
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "priss@movo.com.my",
          messageId: "<priss-personal@x>",
          subject: "Priss personal",
          date: 1_700_000_400_000,
        }),
      );

      const threads = await getVisibleThreadsForUser(env, {
        userId: "u-boss",
        isAdmin: true,
      });

      expect(threads.map((t) => t.subject)).toEqual([
        "Priss claimed",
        "Kee claimed",
        "Unassigned",
      ]);
    });

    it("uses the same visibility predicate for single-thread reads", async () => {
      await seedSharedVisibilityFixture(env);
      await seedUser(env, "u-boss", "boss@movo.com.my");
      await seedMailbox(env, "mb-kee", "kee@movo.com.my", "u-kee");
      await seedMailbox(env, "mb-priss", "priss@movo.com.my", "u-priss");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "kee@movo.com.my",
          messageId: "<kee-personal@x>",
          subject: "Kee personal",
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "priss@movo.com.my",
          messageId: "<priss-personal@x>",
          subject: "Priss personal",
        }),
      );

      const allThreads = [
        ...(await getThreads(env, "mb-shared")),
        ...(await getThreads(env, "mb-kee")),
        ...(await getThreads(env, "mb-priss")),
      ];
      const idBySubject = new Map(allThreads.map((t) => [t.subject, t.id]));

      await expect(
        canUserReadThread(env, idBySubject.get("Unassigned")!, {
          userId: "u-kee",
          isAdmin: false,
        }),
      ).resolves.toBe(true);
      await expect(
        canUserReadThread(env, idBySubject.get("Kee claimed")!, {
          userId: "u-kee",
          isAdmin: false,
        }),
      ).resolves.toBe(true);
      await expect(
        canUserReadThread(env, idBySubject.get("Priss claimed")!, {
          userId: "u-kee",
          isAdmin: false,
        }),
      ).resolves.toBe(false);
      await expect(
        canUserReadThread(env, idBySubject.get("Priss personal")!, {
          userId: "u-kee",
          isAdmin: false,
        }),
      ).resolves.toBe(false);
      await expect(
        canUserReadThread(env, idBySubject.get("Priss claimed")!, {
          userId: "u-boss",
          isAdmin: true,
        }),
      ).resolves.toBe(true);
      await expect(
        canUserReadThread(env, idBySubject.get("Kee personal")!, {
          userId: "u-boss",
          isAdmin: true,
        }),
      ).resolves.toBe(false);
    });
  });

  describe("searchMessagesForOwner (unified search)", () => {
    it("returns only matches from the user's owned mailboxes (scoped in SQL)", async () => {
      await seedUser(env, "u-alice", "alice@gmail.com");
      await seedUser(env, "u-bob", "bob@gmail.com");
      await seedMailbox(env, "mb-a1", "sales@movo.com.my", "u-alice");
      await seedMailbox(env, "mb-b1", "ceo@movo.com.my", "u-bob");

      // Same matching term lands in both Alice's and Bob's mailboxes.
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "sales@movo.com.my",
          messageId: "<a@x>",
          subject: "Quarterly invoice",
          text: "invoice attached",
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "ceo@movo.com.my",
          messageId: "<b@x>",
          subject: "Quarterly invoice",
          text: "invoice attached",
        }),
      );

      const results = await searchMessagesForOwner(env, "invoice", "alice@gmail.com");
      expect(results).toHaveLength(1);
      expect(results[0]?.mailbox_id).toBe("mb-a1");
    });

    it("returns [] for a user with no owned mailboxes (injection-safe)", async () => {
      expect(
        await searchMessagesForOwner(env, "x", "ghost' OR '1'='1"),
      ).toHaveLength(0);
    });
  });

  describe("insertInboundMessage + getThreads", () => {
    it("creates a thread and a message, marked unread", async () => {
      const id = await insertInboundMessage(env, makeInbound());
      expect(id).toMatch(UUID_RE);

      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(1);
      expect(threads[0]?.subject).toBe("Order question");
      expect(threads[0]?.message_count).toBe(1);
      expect(threads[0]?.unread).toBe(1);
      expect(threads[0]?.snippet).toBe("Where is my order?");
    });

    it("creates a new shared-mailbox inbound thread unassigned", async () => {
      await seedMailbox(env, "mb-shared", "hello@movo.com.my", null, "shared");

      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "hello@movo.com.my",
          messageId: "<shared-new@example.com>",
        }),
      );

      const threads = await getThreads(env, "mb-shared");
      expect(threads).toHaveLength(1);
      expect(threads[0]?.assignee_id).toBeNull();
    });

    it("keeps a new personal-mailbox inbound thread unassigned", async () => {
      await insertInboundMessage(env, makeInbound());

      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(1);
      expect(threads[0]?.assignee_id).toBeNull();
      expect(threads[0]?.message_count).toBe(1);
      expect(threads[0]?.unread).toBe(1);
    });

    it("rejects an unknown mailbox address", async () => {
      await expect(
        insertInboundMessage(
          env,
          makeInbound({ mailboxAddress: "ghost@movo.com.my" }),
        ),
      ).rejects.toThrow(/mailbox/i);
    });

    it("groups a reply into the same thread via In-Reply-To", async () => {
      await insertInboundMessage(env, makeInbound());
      await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-2@example.com>",
          inReplyTo: "<msg-1@example.com>",
          references: ["<msg-1@example.com>"],
          subject: "Re: Order question",
          text: "Following up",
          snippet: "Following up",
          date: 1_700_000_100_000,
        }),
      );

      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(1);
      expect(threads[0]?.message_count).toBe(2);
      expect(threads[0]?.last_message_at).toBe(1_700_000_100_000);
      expect(threads[0]?.snippet).toBe("Following up");
    });

    it("leaves the assignee unchanged when an inbound reply matches an existing thread", async () => {
      await seedUser(env, "u-owner", "owner@movo.com.my");
      await seedMailbox(env, "mb-shared", "hello@movo.com.my", null, "shared");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "hello@movo.com.my",
          messageId: "<shared-root@example.com>",
        }),
      );
      const threadId = (await getThreads(env, "mb-shared"))[0]!.id;
      await env.DB.prepare(
        `UPDATE threads SET assignee_id = ? WHERE id = ?`,
      )
        .bind("u-owner", threadId)
        .run();

      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "hello@movo.com.my",
          messageId: "<shared-reply@example.com>",
          inReplyTo: "<shared-root@example.com>",
          references: ["<shared-root@example.com>"],
          subject: "Re: Order question",
        }),
      );

      const thread = await getThread(env, threadId);
      expect(thread?.assignee_id).toBe("u-owner");
      expect(thread?.message_count).toBe(2);
    });

    it("starts a new thread when no reply headers match", async () => {
      await insertInboundMessage(env, makeInbound());
      await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-unrelated@example.com>",
          subject: "Different topic",
          date: 1_700_000_200_000,
        }),
      );
      expect(await getThreads(env, "mb-1")).toHaveLength(2);
    });

    it("carries the latest message id per thread as last_message_id", async () => {
      // A thread groups two messages of different dates; last_message_id must be
      // the NEWEST message's id (not the thread id, not the oldest message).
      const firstId = await insertInboundMessage(env, makeInbound());
      const newestId = await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-2@example.com>",
          inReplyTo: "<msg-1@example.com>",
          references: ["<msg-1@example.com>"],
          subject: "Re: Order question",
          text: "Following up",
          snippet: "Following up",
          date: 1_700_000_100_000,
        }),
      );

      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(1);
      expect(threads[0]?.last_message_id).toBe(newestId);
      expect(threads[0]?.last_message_id).not.toBe(firstId);
      // The bug under repair: the thread id is NOT a message id.
      expect(threads[0]?.last_message_id).not.toBe(threads[0]?.id);
    });

    it("yields last_message_id === null for a thread with no messages", async () => {
      // An empty thread (created directly, no messages) must report null so the
      // UI shows the empty reader instead of opening a phantom message id.
      const tid = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Empty",
        snippet: "s",
        lastMessageAt: 1_700_000_000_000,
        unread: false,
      });
      // upsertThread bumps message_count to 1 but inserts no messages row, so
      // the correlated subquery has nothing to resolve.
      const threads = await getThreads(env, "mb-1");
      const empty = threads.find((t) => t.id === tid);
      expect(empty).toBeDefined();
      expect(empty?.last_message_id).toBeNull();
    });

    it("orders threads by newest activity first", async () => {
      await insertInboundMessage(
        env,
        makeInbound({ date: 1_700_000_000_000, subject: "Old" }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-new@example.com>",
          subject: "New",
          date: 1_700_000_500_000,
        }),
      );
      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(2);
      expect(threads[0]?.subject).toBe("New");
      expect(threads[1]?.subject).toBe("Old");
    });

    it("persists attachments and flags has_attachments", async () => {
      const id = await insertInboundMessage(
        env,
        makeInbound({
          attachments: [
            {
              filename: "invoice.pdf",
              contentType: "application/pdf",
              contentId: null,
              inline: false,
              content: new TextEncoder().encode("pdf-bytes"),
            },
          ],
        }),
      );
      const msg = await getMessage(env, id);
      expect(msg?.has_attachments).toBe(1);
      expect(msg?.attachments).toHaveLength(1);
      expect(msg?.attachments[0]?.filename).toBe("invoice.pdf");
      expect(msg?.attachments[0]?.content_type).toBe("application/pdf");
      expect(msg?.attachments[0]?.size_bytes).toBe(9);
    });

    it("scopes threads to the requested mailbox", async () => {
      await seedMailbox(env, "mb-2", "sales@movo.com.my");
      await insertInboundMessage(env, makeInbound());
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "sales@movo.com.my",
          messageId: "<msg-sales@example.com>",
          subject: "Sales lead",
        }),
      );
      expect(await getThreads(env, "mb-1")).toHaveLength(1);
      const mb2 = await getThreads(env, "mb-2");
      expect(mb2).toHaveLength(1);
      expect(mb2[0]?.subject).toBe("Sales lead");
    });
  });

  describe("getThread / getMessage", () => {
    it("loads a thread with its messages oldest→newest", async () => {
      const firstId = await insertInboundMessage(env, makeInbound());
      await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-2@example.com>",
          inReplyTo: "<msg-1@example.com>",
          references: ["<msg-1@example.com>"],
          text: "later",
          date: 1_700_000_200_000,
        }),
      );

      const threadId = (await getThreads(env, "mb-1"))[0]!.id;
      const thread = await getThread(env, threadId);
      expect(thread).not.toBeNull();
      expect(thread?.messages).toHaveLength(2);
      expect(thread?.messages[0]?.id).toBe(firstId);
      expect(thread!.messages[0]!.date).toBeLessThan(thread!.messages[1]!.date);
    });

    it("returns null for a missing thread", async () => {
      expect(await getThread(env, "does-not-exist")).toBeNull();
    });

    it("returns null for a missing message", async () => {
      expect(await getMessage(env, "does-not-exist")).toBeNull();
    });

    it("stores to_addresses as a JSON array string", async () => {
      const id = await insertInboundMessage(
        env,
        makeInbound({
          to: [addr("support@movo.com.my"), addr("support@movo.com.my")],
        }),
      );
      const msg = await getMessage(env, id);
      expect(msg?.to_addresses).toBe(
        JSON.stringify(["support@movo.com.my", "support@movo.com.my"]),
      );
    });
  });

  describe("searchMessages", () => {
    beforeEach(async () => {
      await insertInboundMessage(
        env,
        makeInbound({
          subject: "Refund request",
          text: "Please refund my purchase",
          snippet: "Please refund my purchase",
        }),
      );
      await insertInboundMessage(
        env,
        makeInbound({
          messageId: "<msg-other@example.com>",
          subject: "Shipping update",
          text: "Your package is on the way",
          snippet: "Your package is on the way",
          date: 1_700_000_300_000,
        }),
      );
    });

    it("matches on subject", async () => {
      const results = await searchMessages(env, "Refund");
      expect(results).toHaveLength(1);
      expect(results[0]?.subject).toBe("Refund request");
    });

    it("matches on body text", async () => {
      const results = await searchMessages(env, "package");
      expect(results).toHaveLength(1);
      expect(results[0]?.subject).toBe("Shipping update");
    });

    it("matches on from_address", async () => {
      const results = await searchMessages(env, "alice@example.com");
      expect(results.length).toBeGreaterThanOrEqual(2);
    });

    it("scopes by mailbox when provided", async () => {
      await seedMailbox(env, "mb-2", "sales@movo.com.my");
      await insertInboundMessage(
        env,
        makeInbound({
          mailboxAddress: "sales@movo.com.my",
          messageId: "<msg-sales@example.com>",
          subject: "Refund elsewhere",
          text: "refund please",
          snippet: "refund please",
        }),
      );
      const scoped = await searchMessages(env, "refund", "mb-2");
      expect(scoped).toHaveLength(1);
      expect(scoped[0]?.subject).toBe("Refund elsewhere");
    });

    it("escapes LIKE wildcards so '%' is matched literally (not match-all)", async () => {
      expect(await searchMessages(env, "%")).toHaveLength(0);
    });

    it("treats an injection string as a literal", async () => {
      expect(await searchMessages(env, "' OR 1=1 --")).toHaveLength(0);
    });

    it("returns empty for no matches", async () => {
      expect(await searchMessages(env, "zzz-nope")).toHaveLength(0);
    });
  });

  describe("upsertThread", () => {
    it("creates a new thread when no id given", async () => {
      const tid = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Hi",
        snippet: "Hello there",
        lastMessageAt: 1_700_000_000_000,
        unread: true,
      });
      expect(tid).toMatch(UUID_RE);
      const thread = await getThread(env, tid);
      expect(thread?.subject).toBe("Hi");
      expect(thread?.unread).toBe(1);
      expect(thread?.message_count).toBe(1);
    });

    it("updates an existing thread's activity and OR-s in unread", async () => {
      const tid = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Hi",
        snippet: "first",
        lastMessageAt: 1_700_000_000_000,
        unread: false,
      });
      const same = await upsertThread(env, {
        mailboxId: "mb-1",
        threadId: tid,
        subject: "Hi",
        snippet: "second",
        lastMessageAt: 1_700_000_900_000,
        unread: true,
      });
      expect(same).toBe(tid);
      const thread = await getThread(env, tid);
      expect(thread?.snippet).toBe("second");
      expect(thread?.last_message_at).toBe(1_700_000_900_000);
      expect(thread?.unread).toBe(1);
      expect(thread?.message_count).toBe(2);
    });

    it("inserts a fresh row if the given threadId is stale", async () => {
      const tid = await upsertThread(env, {
        mailboxId: "mb-1",
        threadId: "11111111-1111-1111-1111-111111111111",
        subject: "Recover",
        snippet: "s",
        lastMessageAt: 1_700_000_000_000,
        unread: false,
      });
      expect(tid).toBe("11111111-1111-1111-1111-111111111111");
      expect(await getThread(env, tid)).not.toBeNull();
    });
  });

  describe("claimThread", () => {
    it("claims an unassigned thread for the given user", async () => {
      await seedUser(env, "u-claimer", "claimer@movo.com.my");
      const threadId = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Needs owner",
        snippet: "s",
        lastMessageAt: 1_700_000_000_000,
        unread: true,
      });

      const won = await claimThread(env, threadId, "u-claimer");

      expect(won).toBe(true);
      const thread = await getThread(env, threadId);
      expect(thread?.assignee_id).toBe("u-claimer");
    });

    it("does not replace an existing assignee", async () => {
      await seedUser(env, "u-first", "first@movo.com.my");
      await seedUser(env, "u-second", "second@movo.com.my");
      const threadId = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Claimed",
        snippet: "s",
        lastMessageAt: 1_700_000_000_000,
        unread: true,
        assigneeId: "u-first",
      });

      const won = await claimThread(env, threadId, "u-second");

      expect(won).toBe(false);
      const thread = await getThread(env, threadId);
      expect(thread?.assignee_id).toBe("u-first");
    });

    it("allows exactly one winner when two users claim the same thread", async () => {
      await seedUser(env, "u-first", "first@movo.com.my");
      await seedUser(env, "u-second", "second@movo.com.my");
      const threadId = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Race",
        snippet: "s",
        lastMessageAt: 1_700_000_000_000,
        unread: true,
      });

      const [firstWon, secondWon] = await Promise.all([
        claimThread(env, threadId, "u-first"),
        claimThread(env, threadId, "u-second"),
      ]);

      expect([firstWon, secondWon].filter(Boolean)).toHaveLength(1);
      const winner = firstWon ? "u-first" : "u-second";
      const thread = await getThread(env, threadId);
      expect(thread?.assignee_id).toBe(winner);
    });
  });

  describe("insertOutboundMessage", () => {
    async function threadAssignee(threadId: string): Promise<string | null> {
      const row = await env.DB.prepare(
        `SELECT assignee_id FROM threads WHERE id = ?`,
      )
        .bind(threadId)
        .first<{ assignee_id: string | null }>();
      return row?.assignee_id ?? null;
    }

    async function latestThreadId(mailboxId: string): Promise<string> {
      const threads = await getThreads(env, mailboxId);
      expect(threads).toHaveLength(1);
      return threads[0]!.id;
    }

    function outboundInput(
      over: Partial<OutboundMessageInput> = {},
    ): OutboundMessageInput {
      return {
        mailboxId: "mb-1",
        messageId: "<out-1@movo.com.my>",
        inReplyTo: null,
        references: null,
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["alice@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Brand new",
        text: "Hello from scratch",
        html: null,
        snippet: "Hello from scratch",
        hasAttachments: false,
        date: 1_700_000_960_000,
        ...over,
      };
    }

    it("stores an outbound copy under an existing thread (read, not unread)", async () => {
      const tid = await upsertThread(env, {
        mailboxId: "mb-1",
        subject: "Re: hi",
        snippet: "reply",
        lastMessageAt: 1_700_000_000_000,
        unread: false,
      });
      const input: OutboundMessageInput = {
        threadId: tid,
        mailboxId: "mb-1",
        messageId: "<out-1@movo.com.my>",
        inReplyTo: "<msg-1@example.com>",
        references: "<msg-1@example.com>",
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["alice@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Re: hi",
        text: "Thanks for reaching out",
        html: "<p>Thanks for reaching out</p>",
        snippet: "Thanks for reaching out",
        hasAttachments: false,
        date: 1_700_000_950_000,
      };
      const mid = await insertOutboundMessage(env, input);
      const msg = await getMessage(env, mid);
      expect(msg?.direction).toBe("outbound");
      expect(msg?.from_address).toBe("support@movo.com.my");
      expect(msg?.unread).toBe(0);
      expect(msg?.to_addresses).toBe(JSON.stringify(["alice@example.com"]));
      expect(msg?.r2_raw_key).toBe(`msg/${mid}.eml`);
    });

    it("creates a real parent thread for a brand-new (non-reply) send so it is visible", async () => {
      // Regression: a non-reply send used to point at a phantom thread id,
      // violating the messages→threads FK so the copy was never persisted.
      // Omitting threadId must now mint a real thread the message is visible in.
      const input: OutboundMessageInput = {
        // threadId omitted → brand-new conversation.
        mailboxId: "mb-1",
        messageId: "<out-new@movo.com.my>",
        inReplyTo: null,
        references: null,
        fromAddress: "support@movo.com.my",
        fromName: "Support",
        toAddresses: ["alice@example.com"],
        ccAddresses: [],
        bccAddresses: [],
        subject: "Brand new",
        text: "Hello from scratch",
        html: null,
        snippet: "Hello from scratch",
        hasAttachments: false,
        date: 1_700_000_960_000,
      };
      const mid = await insertOutboundMessage(env, input);

      // A thread now exists in the mailbox and contains the outbound message.
      const threads = await getThreads(env, "mb-1");
      expect(threads).toHaveLength(1);
      const loaded = await getThread(env, threads[0]!.id);
      expect(loaded).not.toBeNull();
      expect(loaded?.messages).toHaveLength(1);
      expect(loaded?.messages[0]?.id).toBe(mid);
      expect(loaded?.messages[0]?.direction).toBe("outbound");
    });

    it("persists the sender as assignee on a new shared-mailbox thread", async () => {
      await seedUser(env, "u-sender", "sender@movo.com.my");
      await seedMailbox(env, "mb-shared", "hello@movo.com.my", null, "shared");

      await insertOutboundMessage(env, {
        ...outboundInput({
          mailboxId: "mb-shared",
          fromAddress: "hello@movo.com.my",
        }),
        assigneeId: "u-sender",
      });

      const threadId = await latestThreadId("mb-shared");
      expect(await threadAssignee(threadId)).toBe("u-sender");
    });

    it("does not overwrite an existing thread assignee on reply", async () => {
      await seedUser(env, "u-sender", "sender@movo.com.my");
      await seedUser(env, "u-existing", "existing@movo.com.my");
      await seedMailbox(env, "mb-shared", "hello@movo.com.my", null, "shared");
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO threads
           (id, mailbox_id, subject, snippet, last_message_at, message_count,
            unread, assignee_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?)`,
      )
        .bind(
          "thr-assigned",
          "mb-shared",
          "Existing",
          "previous",
          1_700_000_000_000,
          "u-existing",
          now,
          now,
        )
        .run();

      await insertOutboundMessage(env, {
        ...outboundInput({
          threadId: "thr-assigned",
          mailboxId: "mb-shared",
          fromAddress: "hello@movo.com.my",
          subject: "Re: Existing",
        }),
        assigneeId: "u-sender",
      });

      expect(await threadAssignee("thr-assigned")).toBe("u-existing");
    });

    it("leaves a new personal-mailbox thread unassigned when no assignee is provided", async () => {
      await insertOutboundMessage(env, outboundInput());

      const threadId = await latestThreadId("mb-1");
      expect(await threadAssignee(threadId)).toBeNull();
    });
  });

  describe("insertInboundMessage key derivation", () => {
    it("uses the supplied id for the message PK + r2_raw_key + attachment r2_key", async () => {
      // Regression: the inbound handler archived R2 objects under one id while
      // the DB minted its own, orphaning the bytes. The caller-supplied id must
      // now flow into the PK and every R2 key so the row points at real objects.
      const id = "11111111-2222-3333-4444-555555555555";
      const returned = await insertInboundMessage(
        env,
        makeInbound({
          attachments: [
            {
              filename: "a.txt",
              contentType: "text/plain",
              contentId: null,
              inline: false,
              content: new TextEncoder().encode("bytes"),
            },
          ],
        }),
        id,
      );
      expect(returned).toBe(id);

      const msg = await getMessage(env, id);
      expect(msg).not.toBeNull();
      expect(msg?.r2_raw_key).toBe(`msg/${id}.eml`);
      expect(msg?.attachments).toHaveLength(1);
      expect(msg?.attachments[0]?.r2_key).toBe(`att/${id}/0`);
    });

    it("defaults to a fresh uuid when no id is supplied", async () => {
      const returned = await insertInboundMessage(env, makeInbound());
      expect(returned).toMatch(UUID_RE);
    });
  });

  describe("send_log", () => {
    it("inserts then reads a send-log row", async () => {
      const id = await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-1",
        idempotencyKey: "idem-123",
        providerId: "prov-abc",
        status: "queued",
        toAddresses: ["alice@example.com"],
        subject: "Hello",
        error: null,
      });
      expect(id).toMatch(UUID_RE);
      const row = await getSendLog(env, id);
      expect(row?.idempotency_key).toBe("idem-123");
      expect(row?.status).toBe("queued");
      expect(row?.to_addresses).toBe(JSON.stringify(["alice@example.com"]));
    });

    it("updates status / provider id (COALESCE keeps prior provider)", async () => {
      const id = await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-1",
        idempotencyKey: "idem-456",
        providerId: "prov-initial",
        status: "queued",
        toAddresses: ["bob@example.com"],
        subject: "Hi",
        error: null,
      });
      await updateSendLogStatus(env, id, "sent", null, null);
      const row = await getSendLog(env, id);
      expect(row?.status).toBe("sent");
      expect(row?.provider_id).toBe("prov-initial");
    });

    it("records an error and failed status", async () => {
      const id = await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-1",
        idempotencyKey: "idem-789",
        providerId: null,
        status: "queued",
        toAddresses: ["c@example.com"],
        subject: "x",
        error: null,
      });
      await updateSendLogStatus(env, id, "failed", null, "relay 500");
      const row = await getSendLog(env, id);
      expect(row?.status).toBe("failed");
      expect(row?.error).toBe("relay 500");
    });

    it("rejects a duplicate idempotency key (UNIQUE constraint)", async () => {
      await insertSendLog(env, {
        messageId: null,
        mailboxId: "mb-1",
        idempotencyKey: "dup-key",
        providerId: null,
        status: "queued",
        toAddresses: ["a@example.com"],
        subject: "x",
        error: null,
      });
      await expect(
        insertSendLog(env, {
          messageId: null,
          mailboxId: "mb-1",
          idempotencyKey: "dup-key",
          providerId: null,
          status: "queued",
          toAddresses: ["b@example.com"],
          subject: "y",
          error: null,
        }),
      ).rejects.toThrow();
    });

    it("returns null for a missing send-log id", async () => {
      expect(await getSendLog(env, "nope")).toBeNull();
    });
  });

  describe("audit_log", () => {
    it("inserts an audit row with JSON detail and reads it back", async () => {
      const id = await insertAudit(env, {
        userId: null,
        actorEmail: "admin@movo.com.my",
        action: "send",
        targetType: "message",
        targetId: "m-1",
        detail: { to: ["a@x.com"], subject: "Hi" },
        ip: "1.2.3.4",
      });
      expect(id).toMatch(UUID_RE);
      const rows = await getAuditLog(env, 10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action).toBe("send");
      expect(rows[0]?.actor_email).toBe("admin@movo.com.my");
      expect(rows[0]?.detail).toBe(
        JSON.stringify({ to: ["a@x.com"], subject: "Hi" }),
      );
    });

    it("stores null detail when none given", async () => {
      const id = await insertAudit(env, {
        userId: null,
        actorEmail: "a@movo.com.my",
        action: "read",
        targetType: null,
        targetId: null,
        detail: null,
        ip: null,
      });
      const rows = await getAuditLog(env);
      expect(rows.find((r) => r.id === id)?.detail).toBeNull();
    });

    it("returns rows newest-first and honours the limit", async () => {
      await insertAudit(env, {
        userId: null,
        actorEmail: "a@movo.com.my",
        action: "read",
        targetType: null,
        targetId: null,
        detail: null,
        ip: null,
      });
      await insertAudit(env, {
        userId: null,
        actorEmail: "b@movo.com.my",
        action: "delete",
        targetType: null,
        targetId: null,
        detail: null,
        ip: null,
      });
      const rows = await getAuditLog(env, 1);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.action).toBe("delete");
    });
  });
});
