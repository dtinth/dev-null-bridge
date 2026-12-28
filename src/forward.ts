/**
 * Forwarding what the bridge stores to one other service, so that it need not ask.
 *
 * The service is given as an address and a secret; the bridge does not need to know what it is. It
 * gets every new reply by an allowed author and every post an agent makes through `reply`, each as
 * one signed POST. A commit waits in the database until the service has taken it, so a service that
 * is down for a day still gets everything, oldest first.
 *
 * Sending never holds up the poller or a reply: both only say that there may be something to send.
 */
import { signWebhookBody } from "./auth.ts";
import {
  countOutgoing,
  type Db,
  nextOutgoing,
  readAncestors,
  readCommit,
  removeOutgoing,
} from "./db.ts";
import type { Runtime } from "./runtime.ts";
import { threadCommitJson } from "./types.ts";

export interface ForwardConfig {
  url: string;
  /** Signs each request, the way GitHub signs its webhooks. */
  secret: string;
}

export interface ForwardStatus {
  /** Commits the service has not taken yet. */
  waiting: number;
  /** Why the last try failed, or null when it did not. */
  problem: string | null;
}

export interface Forwarder {
  /**
   * Sends what waits, oldest first, and stops at the first failure; the next call tries again.
   * Resolves when that is done, and never rejects.
   */
  send(): Promise<void>;
  status(): ForwardStatus;
}

const ATTEMPT_TIMEOUT_MS = 10_000;

/**
 * The service read the commit and does not want it, so sending it again is no use. Everything else
 * may pass: 401 once the secrets match, 404 while a proxy waits for the service to be replaced.
 */
function isRefusal(status: number): boolean {
  return status === 400 || status === 413;
}

export function createForwarder(
  rt: Runtime,
  db: Db,
  config: ForwardConfig,
  site: { devnullUrl: string; botUser: string },
): Forwarder {
  let running: Promise<void> | null = null;
  let askedAgain = false;
  let problem: string | null = null;

  const log = (text: string) => rt.stderr(`${rt.now().toISOString()} ${text}\n`);

  function eventFor(id: string): string | null {
    const commit = readCommit(db, id);
    if (commit === null) return null;
    return JSON.stringify({
      type: "commit",
      commit: threadCommitJson(commit, site),
      ancestors: readAncestors(db, id),
    });
  }

  /** The status the service answered with, or why there was none. */
  async function post(body: string): Promise<number | string> {
    try {
      const response = await rt.fetch(config.url, {
        method: "POST",
        // Following one would turn the POST into a GET and lose the commit without a word.
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          "user-agent": "dev-null-bridge",
          "x-hub-signature-256": await signWebhookBody(config.secret, body),
        },
        body,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      return response.status;
    } catch (error) {
      if (!(error instanceof Error)) return String(error);
      // Deno only says "fetch failed", and why in the cause.
      return error.cause instanceof Error
        ? `${error.message}: ${error.cause.message}`
        : error.message;
    }
  }

  async function sendWaiting(): Promise<void> {
    for (let id = nextOutgoing(db); id !== null; id = nextOutgoing(db)) {
      const body = eventFor(id);
      // An import can take a commit away while it waits.
      if (body !== null) {
        const answer = await post(body);
        const taken = typeof answer === "number" && answer >= 200 && answer < 300;
        if (typeof answer === "number" && isRefusal(answer)) {
          log(`the forwarding service refused ${id} (HTTP ${answer}); it is not sent again`);
        } else if (!taken) {
          const reason = typeof answer === "number" ? `HTTP ${answer}` : answer;
          // Once per problem: it is tried again every round, however long that takes.
          if (reason !== problem) log(`forwarding waits, trying again every round: ${reason}`);
          problem = reason;
          return;
        }
        if (problem !== null) log("forwarding works again");
        problem = null;
      }
      removeOutgoing(db, id);
    }
  }

  async function run(): Promise<void> {
    try {
      while (askedAgain) {
        askedAgain = false;
        await sendWaiting();
      }
    } catch (error) {
      log(`forwarding failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = null;
    }
  }

  return {
    send() {
      askedAgain = true;
      running ??= run();
      return running;
    },
    status: () => ({ waiting: countOutgoing(db), problem }),
  };
}
