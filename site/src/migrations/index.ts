// The demo's own tables. party-db never creates or alters these: the room runs
// this DDL itself on start, the way an app runs its migrations.
//
// `todos_title_len` is what the "a title the table refuses" button runs into.
// The client schema deliberately has no length limit, so the refusal comes from
// the database and returns as a 409.
export const migrations = [
  `CREATE TABLE IF NOT EXISTS todos (
    id       TEXT PRIMARY KEY,
    title    TEXT NOT NULL,
    done     INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT NOT NULL,
    CONSTRAINT todos_title_len CHECK (length(title) <= 60)
  )`,
  `CREATE TABLE IF NOT EXISTS notes (
    id       TEXT PRIMARY KEY,
    title    TEXT NOT NULL,
    done     INTEGER NOT NULL DEFAULT 0,
    owner_id TEXT NOT NULL
  )`,
]
