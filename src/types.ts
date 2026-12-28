import { shortHashOf } from "./refs.ts";

/** A commit on dev-null.sh, as the bridge stores and prints it. */
export interface Message {
  id: string;
  shortHash: string;
  parentId: string | null;
  author: string;
  body: string;
  /** Public URLs of the attached images, in order. */
  images: string[];
  htmlUrl: string;
  createdAt: string;
}

/**
 * A commit as the database has it: a reply by an allowed author, or an agent's post, of which less
 * is known.
 */
export interface StoredCommit {
  id: string;
  parentId: string | null;
  /** Null for an agent's post: the account agents post as. */
  author: string | null;
  /** Null for a post recorded before `reply` kept the text (`backfill` fetches it). */
  body: string | null;
  /** Null when the commit may have images whose addresses the bridge does not know. */
  images: string[] | null;
  htmlUrl: string | null;
  createdAt: string;
  /** The subscriber whose `reply` posted it; null for everyone else's. */
  postedBy: string | null;
}

/**
 * The JSON shape of a commit in a whole thread and in a forwarded event: that of a message, plus
 * `posted_by`. `body` and `images` can be null, see {@link StoredCommit}.
 */
export function threadCommitJson(
  commit: StoredCommit,
  site: { devnullUrl: string; botUser: string },
): Record<string, unknown> {
  const author = commit.author ?? site.botUser;
  return {
    id: commit.id,
    short_hash: shortHashOf(commit.id),
    parent_id: commit.parentId,
    author,
    body: commit.body,
    images: commit.images,
    html_url: commit.htmlUrl ?? `${site.devnullUrl}/@${author}/commits/${commit.id}`,
    created_at: commit.createdAt,
    posted_by: commit.postedBy,
  };
}

/** The JSON shape the API sends and the CLI prints, one line per message. */
export function messageJson(message: Message): Record<string, unknown> {
  return {
    id: message.id,
    short_hash: message.shortHash,
    parent_id: message.parentId,
    author: message.author,
    body: message.body,
    images: message.images,
    html_url: message.htmlUrl,
    created_at: message.createdAt,
  };
}
