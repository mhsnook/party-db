// What each access oracle law simulates in Postgres, and where party-db knowingly
// answers differently. The oracles never run Postgres. `test/pg/postgres-equivalents.test.ts`
// runs each `sql` here against a real Postgres and checks `postgres`, so a claim
// about Postgres in this table is checked, not remembered.
//
// The room fixture is cookbook 6 as Postgres RLS: `posts` with a SELECT policy for
// public, own and friends' posts, and owner-only INSERT, UPDATE and DELETE
// policies, read by a role subject to RLS. `app.uid` stands in for the `sub`
// claim. Each policy wraps it in NULLIF(…, ''): once a connection has set it in a
// transaction, Postgres reads it back as '' rather than NULL, and a bare
// `author_id = current_setting(…)` then admits a signed-out writer, and the `friendships` table for what `loadViewer` reads. Alice and bob
// are friends; alice owns p1 (friends-only) and p2 (public).
//
// verdict:
//   same      party-db gives the answer Postgres gives
//   refused   Postgres rejects the policy or query as ill-typed, and party-db
//             refuses the rule when it compiles
//   differs   party-db answers differently, on purpose; `partyDb` says how
//   none      Postgres has no counterpart; `partyDb` says what the law adds

export type PostgresAnswer = { value: unknown } | { rowCount: number } | { error: string }

export type Equivalent = {
  oracle: 'read-rules-parity' | 'access-room'
  law: string
  postgres: string
  // run as the user `as` in the room fixture (null: signed out), or on its own
  // when `as` is absent
  sql?: string
  as?: string | null
  // run first, as the table owner
  setup?: string
  answer?: PostgresAnswer
  verdict: 'same' | 'refused' | 'differs' | 'none'
  partyDb: string
}

export const ROOM_FIXTURE = `
  CREATE SCHEMA eq_room;
  SET search_path = eq_room;
  CREATE TABLE posts (id text PRIMARY KEY, author_id text NOT NULL DEFAULT NULLIF(current_setting('app.uid', true), ''), visibility text NOT NULL);
  CREATE TABLE friendships (user_id text, friend_id text);
  ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
  CREATE POLICY rd ON posts FOR SELECT USING (
    visibility = 'public' OR author_id = NULLIF(current_setting('app.uid', true), '')
    OR author_id IN (SELECT friend_id FROM friendships WHERE user_id = NULLIF(current_setting('app.uid', true), '')));
  CREATE POLICY ins ON posts FOR INSERT WITH CHECK (author_id = NULLIF(current_setting('app.uid', true), ''));
  CREATE POLICY upd ON posts FOR UPDATE USING (author_id = NULLIF(current_setting('app.uid', true), '')) WITH CHECK (author_id = NULLIF(current_setting('app.uid', true), ''));
  CREATE POLICY del ON posts FOR DELETE USING (author_id = NULLIF(current_setting('app.uid', true), ''));
  GRANT USAGE ON SCHEMA eq_room TO eq_reader;
  GRANT SELECT, INSERT, UPDATE, DELETE ON posts, friendships TO eq_reader;
  INSERT INTO posts VALUES ('p1', 'alice', 'friends'), ('p2', 'alice', 'public');
  INSERT INTO friendships VALUES ('alice', 'bob'), ('bob', 'alice');
`

export const EQUIVALENTS: Equivalent[] = [
  // ---- read-rules-parity: a read rule is a policy's FOR SELECT USING (…) ----
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: 'USING admits a row only when it is true; NULL hides the row',
    sql: `SELECT count(*)::int FROM (VALUES (NULL::int)) v(n) WHERE n = 1 OR NOT (n = 1)`,
    answer: { value: 0 },
    verdict: 'same',
    partyDb: 'a row whose verdict is unknown is not read',
  },
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: 'x NOT IN (a, NULL) is NULL when x is not a',
    sql: `SELECT ('b' NOT IN ('a', NULL)) IS NULL`,
    answer: { value: true },
    verdict: 'same',
    partyDb: 'not(inArray(x, [a, null])) admits no row',
  },
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: 'x = ANY of an empty array is false, even for a NULL x',
    sql: `SELECT NOT (NULL::text = ANY('{}'::text[]))`,
    answer: { value: true },
    verdict: 'same',
    partyDb: 'inArray(x, []) is false, so its not() admits every row',
  },
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: "an untyped literal takes its column's type: int = '01' and int = ' 1' match 1",
    sql: `SELECT 1::int = '01' AND 1::int = ' 1'`,
    answer: { value: true },
    verdict: 'same',
    partyDb: "the uid claim '1' matches an integer owner 1",
  },
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: "a literal that cannot cast to the column's type is an error: int = 'x1'",
    sql: `SELECT 1::int = 'x1'`,
    answer: { error: '22P02' },
    verdict: 'differs',
    partyDb: 'the comparison matches no row; the rest of the rule still judges it',
  },
  {
    oracle: 'read-rules-parity',
    law: 'predicate agrees / sql agrees',
    postgres: 'a text column compared with a number is an error',
    sql: `SELECT '1'::text = 1`,
    answer: { error: '42883' },
    verdict: 'differs',
    partyDb: "the number converts to text, so '1' = 1 matches; owner ids compare as text (§17)",
  },
  {
    oracle: 'read-rules-parity',
    law: 'refusal',
    postgres: 'a boolean compared with a number is an error',
    sql: `SELECT true = 1`,
    answer: { error: '42883' },
    verdict: 'refused',
    partyDb: 'ReadRuleError when the rule compiles',
  },
  {
    oracle: 'read-rules-parity',
    law: 'refusal',
    postgres: 'a non-boolean where a condition is expected is an error',
    sql: `SELECT 1 WHERE 1`,
    answer: { error: '42804' },
    verdict: 'refused',
    partyDb: 'ReadRuleError when the rule compiles',
  },
  {
    oracle: 'read-rules-parity',
    law: 'refusal',
    postgres: 'a range comparison on text orders by collation',
    sql: `SELECT 'b'::text > 'a'`,
    answer: { value: true },
    verdict: 'differs',
    partyDb: 'refused: SQLite orders text by bytes and JS by UTF-16 units, so no lowering agrees',
  },
  {
    oracle: 'read-rules-parity',
    law: 'refusal',
    postgres: "a boolean column accepts the text 'true'",
    sql: `SELECT true = 'true'`,
    answer: { value: true },
    verdict: 'differs',
    partyDb: 'refused: a boolean column compares with booleans only',
  },
  {
    oracle: 'read-rules-parity',
    law: 'refusal',
    postgres: 'a policy may call LIKE, upper(), or any other function',
    sql: `SELECT 'abc' LIKE 'a%'`,
    answer: { value: true },
    verdict: 'differs',
    partyDb: 'refused: a rule uses eq, gt, gte, lt, lte, and, or, not, inArray and isNull only',
  },

  // ---- access-room: the room's writes and reads are RLS over the fixture ----
  {
    oracle: 'access-room',
    law: 'a fresh connect holds what its user may read',
    postgres: 'SELECT * FROM posts as the user returns what the SELECT policy admits',
    as: 'bob',
    sql: `SELECT string_agg(id, ',' ORDER BY id) FROM posts`,
    answer: { value: 'p1,p2' },
    verdict: 'same',
    partyDb: "a fresh connect's snapshot holds the same rows",
  },
  {
    oracle: 'access-room',
    law: 'a fresh connect holds what its user may read',
    postgres: 'a stranger sees only public posts',
    as: 'carol',
    sql: `SELECT string_agg(id, ',' ORDER BY id) FROM posts`,
    answer: { value: 'p2' },
    verdict: 'same',
    partyDb: "a fresh connect's snapshot holds the same rows",
  },
  {
    oracle: 'access-room',
    law: 'a socket holds what its user may read',
    postgres: 'the SELECT policy reads friendships live, so an unfriending hides the post on the next query',
    as: 'bob',
    sql: `DELETE FROM friendships WHERE user_id = 'bob'; SELECT string_agg(id, ',' ORDER BY id) FROM posts`,
    answer: { value: 'p2' },
    verdict: 'same',
    partyDb:
      'the same, once the app calls refreshViewer: the viewer is a cached copy of what the subquery reads, and the oracle changes the graph only together with refreshViewer',
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: "an INSERT naming another author fails WITH CHECK: 42501",
    as: 'bob',
    sql: `INSERT INTO posts VALUES ('p3', 'alice', 'public')`,
    answer: { error: '42501' },
    verdict: 'same',
    partyDb: '403, the status the Postgres mode maps 42501 to',
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: 'an INSERT of a key that exists fails its primary key: 23505',
    as: 'alice',
    sql: `INSERT INTO posts VALUES ('p1', 'alice', 'public')`,
    answer: { error: '23505' },
    verdict: 'same',
    partyDb: '409',
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: "an UPDATE that hands the row to another author fails WITH CHECK: 42501",
    as: 'alice',
    sql: `UPDATE posts SET author_id = 'carol' WHERE id = 'p1'`,
    answer: { error: '42501' },
    verdict: 'same',
    partyDb: '403',
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: "an UPDATE of another user's row matches no row, silently",
    as: 'bob',
    sql: `UPDATE posts SET visibility = 'public' WHERE id = 'p1'`,
    answer: { rowCount: 0 },
    verdict: 'differs',
    partyDb: "403: the write gate reads the stored row, so it tells the writer the row exists and is not theirs",
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: "a DELETE of another user's row matches no row, silently",
    as: 'bob',
    sql: `DELETE FROM posts WHERE id = 'p2'`,
    answer: { rowCount: 0 },
    verdict: 'differs',
    partyDb: '403, as for the update',
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: 'an UPDATE of a missing row matches no row, silently',
    as: 'alice',
    sql: `UPDATE posts SET visibility = 'public' WHERE id = 'nope'`,
    answer: { rowCount: 0 },
    verdict: 'differs',
    partyDb: "409 missing-row: an update must hit a row (§16), so a phantom op never reaches the _oplog",
  },
  {
    oracle: 'access-room',
    law: 'write outcome',
    postgres: 'a signed-out INSERT fails WITH CHECK, since the uid is NULL: 42501',
    as: null,
    sql: `INSERT INTO posts (id, visibility) VALUES ('p4', 'public')`,
    answer: { error: '42501' },
    verdict: 'differs',
    partyDb: '401 before any SQL runs: anonymous writes fail closed',
  },
  {
    oracle: 'access-room',
    law: 'committed rows',
    postgres: 'the table owner is not subject to RLS (without FORCE), so it can hand a row to anyone',
    sql: `UPDATE eq_room.posts SET author_id = 'carol' WHERE id = 'p1'`,
    answer: { rowCount: 1 },
    verdict: 'same',
    partyDb: "host code's commit() skips the write gate, and the read filter still judges every socket",
  },
  {
    oracle: 'access-room',
    law: 'a socket holds what its user may read',
    postgres: 'a SELECT policy whose subquery fails makes the whole SELECT fail',
    as: 'bob',
    setup: `REVOKE SELECT ON eq_room.friendships FROM eq_reader`,
    sql: `SELECT count(*) FROM posts`,
    answer: { error: '42501' },
    verdict: 'differs',
    partyDb: 'a loadViewer that throws denies that user every row of every expression collection, with no error on the socket',
  },
  {
    oracle: 'access-room',
    law: 'a socket holds what its user may read',
    postgres: 'none: Postgres answers queries and pushes nothing to a reader',
    verdict: 'none',
    partyDb:
      'every live socket converges on what a fresh SELECT would return after each write, refresh, reconnect and wake; a row that leaves reach arrives as a delete',
  },
  {
    oracle: 'access-room',
    law: 'a frame carries no prior row the socket could not read',
    postgres: 'none: a reader never receives a row version its policy did not admit',
    verdict: 'none',
    partyDb: 'an update that moves a row into reach arrives as an insert without previousValue',
  },
]
