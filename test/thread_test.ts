/** What another service asks of the server: a whole thread, and a post it may ask for twice. */
import { assertEquals, assertStringIncludes } from "@std/assert";
import { ingest, recordPost, setMeta, startForwarding } from "../src/db.ts";
import { commitJson, type FakeOptions } from "../src/fake_runtime.ts";
import type { Forwarder } from "../src/forward.ts";
import { message, uuid } from "../src/test_util.ts";
import { createServer } from "../src/server.ts";
import { API, harness, ROOT, serverRuntime, TOKEN } from "./harness.ts";

const BOT_FEED = "https://dev-null.sh/api/v1/users/dtinth-bot/commits?replies=1";
const FIRST_TRY = "2026-10-19T12:00:00Z";

async function service(options: FakeOptions = {}) {
  const h = await harness({ server: serverRuntime(options) });
  const ask = async (path: string, init: RequestInit = {}) => {
    const response = await h.handler(
      new Request(`https://bridge.example${path}`, {
        ...init,
        headers: { authorization: `Bearer ${TOKEN}` },
      }),
    );
    return { status: response.status, body: await response.json() };
  };
  const reply = (fields: Record<string, string>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries({ name: "claw-12", commit: ROOT, ...fields })) {
      body.set(name, value);
    }
    return ask("/api/reply", { method: "POST", body });
  };
  const posts = () => h.server.commands.length;
  return { h, db: h.server.openDb(), ask, reply, posts };
}

/** The routes of a server that knows ROOT, with these commits in the bot's replies feed. */
const withFeed = (commits: unknown[]): FakeOptions => ({
  routes: {
    [`${API}/${ROOT}`]: { data: commitJson(ROOT, null, { body: "Please build X" }) },
    [BOT_FEED]: { data: commits },
  },
});

Deno.test("a whole thread is the commit and all that is stored under it, by anyone, in order", async () => {
  const { db, ask } = await service();
  ingest(db, [message(uuid(3), ROOT), message(uuid(6), uuid(5))]);
  recordPost(db, {
    id: uuid(4),
    parentId: uuid(3),
    subscriber: "a",
    createdAt: "t",
    body: "On it",
  });
  recordPost(db, { id: uuid(5), parentId: uuid(4), subscriber: "b", createdAt: "t" });
  ingest(db, [message(uuid(8), uuid(7), { body: "another thread" })]);

  const { status, body } = await ask(`/api/thread?commit=${ROOT}`);

  assertEquals(status, 200);
  assertEquals(
    // deno-lint-ignore no-explicit-any
    body.commits.map((c: any) => [c.id, c.parent_id, c.author, c.body, c.posted_by]),
    [
      [ROOT, null, "dtinth", "Please build X", null],
      [uuid(3), ROOT, "dtinth", `body of ${uuid(3)}`, null],
      [uuid(4), uuid(3), "dtinth-bot", "On it", "a"],
      // Recorded before the bridge kept the text of posts.
      [uuid(5), uuid(4), "dtinth-bot", null, "b"],
      [uuid(6), uuid(5), "dtinth", `body of ${uuid(6)}`, null],
    ],
  );
  assertEquals(body.commits[3].html_url, `https://dev-null.sh/@dtinth-bot/commits/${uuid(5)}`);
  assertStringIncludes(body.warning, "poller has never run");
});

Deno.test("reading a thread follows nothing, and needs no site for a commit that is stored", async () => {
  const { h, db, ask } = await service();
  ingest(db, [message(uuid(3), ROOT), message(uuid(4), uuid(3))]);

  const { body } = await ask(
    `/api/thread?commit=${encodeURIComponent(`https://dev-null.sh/@dtinth/commits/${uuid(3)}`)}`,
  );

  assertEquals(body.commits.map((c: { id: string }) => c.id), [uuid(3), uuid(4)]);
  // It says that there is more above.
  assertEquals(body.commits[0].parent_id, ROOT);
  assertEquals(h.server.fetched, []);
  assertEquals((await ask("/api/threads")).body, { threads: [] });
});

Deno.test("a thread that is not public, no commit, and no token are told apart", async () => {
  const { h, ask } = await service();
  assertEquals((await ask(`/api/thread?commit=${uuid(99)}`)).status, 404);
  assertEquals((await ask("/api/thread")).status, 400);
  const url = `https://bridge.example/api/thread?commit=${ROOT}`;
  assertEquals((await h.handler(new Request(url))).status, 401);
});

Deno.test("a reply says who posted it and when", async () => {
  const { reply } = await service();
  assertEquals((await reply({ text: "Done" })).body, {
    id: uuid(2),
    url: `https://dev-null.sh/@dtinth-bot/commits/${uuid(2)}`,
    author: "dtinth-bot",
    created_at: "2026-10-19T12:00:00.000Z",
  });
});

Deno.test("a second try of a reply that was recorded answers with the first one", async () => {
  const { reply, posts } = await service();
  const first = await reply({ text: "Done\nand pushed" });

  const second = await reply({ text: "Done\nand pushed", since: FIRST_TRY });

  assertEquals(second, first);
  assertEquals(posts(), 1);
});

Deno.test("a second try finds a reply that reached the site without being recorded", async () => {
  const id = uuid(5);
  const { db, reply, posts, ask } = await service(
    withFeed([commitJson(id, ROOT, { author: "dtinth-bot", body: "Done" })]),
  );
  startForwarding(db);

  const { status, body } = await reply({ text: "Done\n", since: FIRST_TRY });

  assertEquals([status, body.id, posts()], [200, id, 0]);
  // From now on it is a post like any other: in the thread, and followed by who asked for it.
  const thread = await ask(`/api/thread?commit=${ROOT}`);
  assertEquals(thread.body.commits.at(-1).posted_by, "claw-12");
  assertEquals((await ask("/api/threads?name=claw-12")).body.threads.length, 1);
});

Deno.test("a second try posts when the reply is nowhere, and is not fooled by look-alikes", async () => {
  const old = { ...commitJson(uuid(5), ROOT, { author: "dtinth-bot", body: "Done" }) };
  old["created_at"] = "2026-10-19T11:00:00Z";
  const { reply, posts } = await service(withFeed([
    old,
    commitJson(uuid(6), uuid(9), { author: "dtinth-bot", body: "Done" }),
    commitJson(uuid(7), ROOT, { author: "dtinth-bot", body: "Done too" }),
    commitJson(uuid(8), ROOT, { author: "stranger", body: "Done" }),
  ]));

  const { body } = await reply({ text: "Done", since: FIRST_TRY });

  assertEquals([body.id, posts()], [uuid(2), 1]);
});

Deno.test("a second try takes no other recorded post for its own", async () => {
  const { db, reply, posts } = await service(withFeed([]));
  const record = (n: number, body: string, createdAt: string) =>
    recordPost(db, { id: uuid(n), parentId: ROOT, subscriber: "claw-12", createdAt, body });
  record(20, "Done", "2026-10-19T11:00:00.000Z");
  record(21, "Done too", "2026-10-19T12:00:00.000Z");

  const { body } = await reply({ text: "Done", since: FIRST_TRY });

  assertEquals([body.id, posts()], [uuid(2), 1]);
});

Deno.test("a post with images says that it does not know where they are", async () => {
  const { ask } = await service();
  const png = new File([new Uint8Array(1)], "a.png", { type: "image/png" });
  const body = new FormData();
  body.set("name", "x");
  body.set("commit", ROOT);
  body.set("text", "Look");
  body.set("image", png);
  await ask("/api/reply", { method: "POST", body });

  const thread = await ask(`/api/thread?commit=${ROOT}`);

  assertEquals(thread.body.commits.find((c: { id: string }) => c.id === uuid(2)).images, null);
});

Deno.test("a second try does not post while the site cannot be asked", async () => {
  // Without a route, the bot's feed is a 404.
  const { reply, posts } = await service();
  assertEquals((await reply({ text: "Done", since: FIRST_TRY })).status, 502);
  assertEquals(posts(), 0);
});

Deno.test("tries at the same time end in one post", async () => {
  const { reply, posts, h } = await service(withFeed([]));
  const run = h.server.runCommand;
  h.server.runCommand = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return await run.apply(h.server, args);
  };
  const first = reply({ text: "Done" });
  const answers = await Promise.all([
    first,
    reply({ text: "Done", since: FIRST_TRY }),
    reply({ text: "Done", since: FIRST_TRY }),
  ]);
  assertEquals(posts(), 1);
  assertEquals(new Set(answers.map((a) => a.body.id)).size, 1);

  const other = await service(withFeed([]));
  await Promise.all([1, 2].map(() => other.reply({ text: "Hi", since: FIRST_TRY })));
  assertEquals(other.posts(), 1);
});

Deno.test("without since, the same text can be posted twice, as before", async () => {
  const { reply, posts } = await service();
  await reply({ text: "ok" });
  await reply({ text: "ok" });
  assertEquals(posts(), 2);
});

Deno.test("a since that is not a time is refused before anything is posted", async () => {
  const { reply, posts } = await service();
  assertEquals((await reply({ text: "Done", since: "yesterday" })).status, 400);
  assertEquals(posts(), 0);
});

Deno.test("each post is announced to the forwarder, and status shows how forwarding goes", async () => {
  let announced = 0;
  const forwarder: Forwarder = {
    send: () => Promise.resolve(void announced++),
    status: () => ({ waiting: 3, problem: "HTTP 401" }),
  };
  const h = await harness();
  const handler = createServer(h.server, h.server.openDb(), h.config, forwarder);
  h.agent.fetch = (input, init) => handler(new Request(input, init));
  setMeta(h.server.openDb(), "poller_heartbeat", h.server.now().toISOString());

  assertEquals(await h.run("reply", "x", ROOT, "Done"), 0);
  assertEquals(announced, 1);
  assertEquals(await h.run("status"), 0);
  assertStringIncludes(h.agent.out.join(""), "forwarding: STUCK, HTTP 401 (3 waiting)\n");
});
