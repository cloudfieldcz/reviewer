import { sql } from 'drizzle-orm';
import { boolean, doublePrecision, index, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

const id = () => integer('id').primaryKey().generatedByDefaultAsIdentity();

/** UTC, read and written as 'YYYY-MM-DD HH:MM:SS' – the format the API and every formatter expect. */
const utc = (name: string) => timestamp(name, { mode: 'string', precision: 0 });
const utcNow = sql`(now() at time zone 'utc')`;

export const users = pgTable('users', {
  id: id(),
  oid: text('oid').notNull().unique(),
  email: text('email').notNull(),
  name: text('name'),
  /** 'admin' | 'user' – cache of the last login only; the oauth2-proxy header is authoritative */
  role: text('role').notNull().default('user'),
  createdAt: utc('created_at').notNull().default(utcNow),
  lastSeenAt: utc('last_seen_at').notNull().default(utcNow),
});

export const projects = pgTable('projects', {
  id: id(),
  name: text('name').notNull(),
  /** https://test.example.com  (no trailing slash) */
  baseUrl: text('base_url').notNull(),
  /** 'url' (proxied website) | 'static' (uploaded build served from SITES_DIR; base_url is '') */
  kind: text('kind').notNull().default('url'),
  /** When the last upload of a 'static' project finished; null until then. */
  siteUploadedAt: utc('site_uploaded_at'),
  /** Offer the iPhone 15 viewport on the review screen; off for sites not built for phones. */
  phoneView: boolean('phone_view').notNull().default(true),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: utc('created_at').notNull().default(utcNow),
});

export const comments = pgTable(
  'comments',
  {
    id: id(),
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** '/contact?x=1' – path + query without origin */
    pagePath: text('page_path').notNull(),
    /** 'desktop' | 'phone' – the simulated viewport the comment was made in; the DOM differs between them */
    viewport: text('viewport').notNull().default('desktop'),
    body: text('body').notNull(),
    // element anchors
    selector: text('selector'),
    xpath: text('xpath'),
    textSnippet: text('text_snippet'),
    tagName: text('tag_name'),
    rectTop: doublePrecision('rect_top'),
    /** JSON `{label?, state?}` from the page's `reviewerContext()` at the time of the comment; null if the page has none. */
    context: text('context'),
    /** 'open' | 'approved' | 'rejected' – the verdict on the comment; plain text in the database, `normalizeStatus()` is the gate. */
    status: text('status').notNull().default('open'),
    /** When the status was last changed; null while open. */
    statusAt: utc('status_at'),
    /** Who decided; SET NULL so deleting a user never deletes a verdict. */
    statusBy: integer('status_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: utc('created_at').notNull().default(utcNow),
    updatedAt: utc('updated_at').notNull().default(utcNow),
  },
  (t) => [
    index('comments_project_path_idx').on(t.projectId, t.pagePath),
    index('comments_user_idx').on(t.userId),
  ],
);

/**
 * Flat list of replies under a comment – a thread, not a tree. Kept out of `comments` on purpose:
 * anchoring, viewport, marker numbering and the project comment counts all query `comments`, and a
 * self-join would mean teaching every one of those about parent rows.
 */
export const commentReplies = pgTable(
  'comment_replies',
  {
    id: id(),
    commentId: integer('comment_id')
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    createdAt: utc('created_at').notNull().default(utcNow),
    updatedAt: utc('updated_at').notNull().default(utcNow),
  },
  (t) => [index('comment_replies_comment_idx').on(t.commentId)],
);

/**
 * Who may decide a project's comments without being a global admin. A membership fact keyed on
 * `users.id`, not a copy of a role – the global role still comes from the oauth2-proxy headers on
 * every request. Ownership grants rights on one project's comments, never access to the app.
 */
export const projectOwners = pgTable(
  'project_owners',
  {
    projectId: integer('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    addedAt: utc('added_at').notNull().default(utcNow),
    /** Who granted it – a privilege grant is the one thing worth a trace. */
    addedBy: integer('added_by').references(() => users.id, { onDelete: 'set null' }),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] }), index('project_owners_user_idx').on(t.userId)],
);

export type User = typeof users.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type Comment = typeof comments.$inferSelect;
export type CommentReply = typeof commentReplies.$inferSelect;
export type ProjectOwner = typeof projectOwners.$inferSelect;
