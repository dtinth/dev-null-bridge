import { assertEquals, assertStringIncludes } from "@std/assert";
import { type Db, ingest, openDbAt, recordPost, startForwarding, stopForwarding } from "./db.ts";
import { fakeRuntime } from "./fake_runtime.ts";
import { createForwarder } from "./forward.ts";
import { message, uuid } from "./test_util.ts";

const URL = "https://service.example/events";
const SECRET = "a forwarding secret that is long enough";
const SITE = { devnullUrl: "https://dev-null.sh", botUser: "dtinth-bot" };

interface Received {
  type: string;
  commit: Record<string, unknown>;
  ancestors: string[];
}

/** A forwarder whose service gives these answers in turn, then takes everything. */
function setUp(answers: (number | Error)[] = []) {
  const rt = fakeRuntime();
  const db = openDbAt(":memory:");
  const requests: { headers: Headers; body: string; redirect: string | undefined }[] = [];
  const taken: Received[] = [];
  rt.fetch = (_input, init) => {
    const body = String(init?.body);
    requests.push({ headers: new Headers(init?.headers), body, redirect: init?.redirect });
    const answer = answers.shift() ?? 200;
    if (answer instanceof Error) return Promise.reject(answer);
    if (answer === 200) taken.push(JSON.parse(body));
    return Promise.resolve(new Response(null, { status: answer }));
  };
  const forwarder = createForwarder(rt, db, { url: URL, secret: SECRET }, SITE);
  const ids = () => taken.map((event) => event.commit["id"]);
  return { rt, db, requests, taken, ids, forwarder };
}

const post = (db: Db, id: string, parentId: string) =>
  recordPost(db, {
    id,
    parentId,
    subscriber: "claw-12",
    createdAt: "2026-10-19T12:00:01Z",
    body: "Done",
    htmlUrl: `https://dev-null.sh/@dtinth-bot/commits/${id}`,
    images: [],
  });

Deno.test("a reply and an agent's post are forwarded once, with what is above them", async () => {
  const { db, taken, forwarder } = setUp();
  startForwarding(db);
  ingest(db, [message(uuid(2), uuid(1))]);
  post(db, uuid(3), uuid(2));

  await forwarder.send();
  await forwarder.send();

  assertEquals(taken, [
    {
      type: "commit",
      commit: {
        id: uuid(2),
        short_hash: "0000002",
        parent_id: uuid(1),
        author: "dtinth",
        body: `body of ${uuid(2)}`,
        images: [],
        html_url: `https://dev-null.sh/@dtinth/commits/${uuid(2)}`,
        created_at: "2026-10-19T12:00:00Z",
        posted_by: null,
      },
      ancestors: [uuid(1)],
    },
    {
      type: "commit",
      commit: {
        id: uuid(3),
        short_hash: "0000003",
        parent_id: uuid(2),
        author: "dtinth-bot",
        body: "Done",
        images: [],
        html_url: `https://dev-null.sh/@dtinth-bot/commits/${uuid(3)}`,
        created_at: "2026-10-19T12:00:01Z",
        posted_by: "claw-12",
      },
      ancestors: [uuid(1), uuid(2)],
    },
  ]);
  assertEquals(forwarder.status(), { waiting: 0, problem: null });
});

Deno.test("each request is signed like a GitHub webhook and never follows a redirect", async () => {
  const { db, requests, forwarder } = setUp();
  startForwarding(db);
  ingest(db, [message(uuid(2), uuid(1), { body: "ภาษาไทย" })]);

  await forwarder.send();

  // Checked with Node's own HMAC, not with the code that made it.
  const { createHmac } = await import("node:crypto");
  const { headers, body, redirect } = requests[0]!;
  assertEquals(
    headers.get("x-hub-signature-256"),
    `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
  );
  assertEquals(redirect, "manual");
});

Deno.test("nothing is kept for forwarding while it is off, or from before it was turned on", async () => {
  const { db, ids, forwarder } = setUp();
  ingest(db, [message(uuid(2), uuid(1))]);
  startForwarding(db);
  await forwarder.send();
  assertEquals(ids(), []);

  ingest(db, [message(uuid(3), uuid(1))]);
  stopForwarding(db);
  ingest(db, [message(uuid(4), uuid(1))]);
  startForwarding(db);
  ingest(db, [message(uuid(5), uuid(1))]);
  await forwarder.send();

  assertEquals(ids(), [uuid(5)]);
});

Deno.test("a commit waits while the service is down, and everything arrives in order after", async () => {
  const down = [new TypeError("connection refused"), new TypeError("connection refused")];
  const { rt, db, ids, requests, forwarder } = setUp([...down, 502, 401, 404, 302]);
  startForwarding(db);
  ingest(db, [message(uuid(2), uuid(1)), message(uuid(3), uuid(1))]);

  for (let round = 0; round < 6; round++) await forwarder.send();
  assertEquals(ids(), []);
  assertEquals(requests.length, 6);
  assertEquals(forwarder.status(), { waiting: 2, problem: "HTTP 302" });

  await forwarder.send();
  assertEquals(ids(), [uuid(2), uuid(3)]);
  assertEquals(forwarder.status(), { waiting: 0, problem: null });
  const log = rt.err.join("");
  assertEquals(log.match(/connection refused/g)?.length, 1);
  assertEquals(log.match(/works again/g)?.length, 1);
});

Deno.test("what waits is in the database, so a restart loses nothing", async () => {
  const { db, forwarder } = setUp([503]);
  startForwarding(db);
  ingest(db, [message(uuid(2), uuid(1))]);
  await forwarder.send();

  const after = setUp();
  startForwarding(db);
  const restarted = createForwarder(after.rt, db, { url: URL, secret: SECRET }, SITE);
  await restarted.send();

  assertEquals(after.ids(), [uuid(2)]);
});

Deno.test("a commit that the service refuses does not hold back the ones after it", async () => {
  const { rt, db, ids, forwarder } = setUp([400, 413]);
  startForwarding(db);
  ingest(db, [2, 3, 4].map((n) => message(uuid(n), uuid(1))));

  await forwarder.send();

  assertEquals(ids(), [uuid(4)]);
  assertStringIncludes(rt.err.join(""), `refused ${uuid(2)} (HTTP 400)`);
});

Deno.test("calls at the same time share one round, and none of them is forgotten", async () => {
  const { rt, db, ids, requests, forwarder } = setUp();
  startForwarding(db);
  ingest(db, [message(uuid(2), uuid(1))]);
  const answer = rt.fetch;
  rt.fetch = (input, init) => {
    // One more arrives, and is announced, while the first is on its way.
    if (requests.length === 0) {
      ingest(db, [message(uuid(3), uuid(1))]);
      forwarder.send();
    }
    return answer(input, init);
  };

  await Promise.all([forwarder.send(), forwarder.send()]);

  assertEquals(ids(), [uuid(2), uuid(3)]);
});
