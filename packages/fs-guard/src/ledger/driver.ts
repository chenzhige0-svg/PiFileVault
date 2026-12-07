import { createRequire } from "node:module";

export type SqlValue = string | number | bigint | null | Uint8Array;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqliteStatement {
  run(...params: SqlValue[]): SqliteRunResult;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

export interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

export type SqliteDriverName = "better-sqlite3" | "node:sqlite";

export interface OpenDatabaseOptions {
  file: string;
  driver?: "auto" | SqliteDriverName;
}

export interface OpenedDatabase {
  connection: SqliteConnection;
  driver: SqliteDriverName;
}

interface BetterStatement {
  run(...params: SqlValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

interface BetterDatabase {
  exec(sql: string): void;
  prepare(sql: string): BetterStatement;
  close(): void;
}

type BetterConstructor = new (file: string) => BetterDatabase;

function toNumber(value: number | bigint): number {
  return typeof value === "bigint" ? Number(value) : value;
}

function wrapBetter(connection: BetterDatabase): SqliteConnection {
  return {
    exec: (sql) => connection.exec(sql),
    prepare: (sql) => {
      const statement = connection.prepare(sql);
      return {
        run: (...params) => {
          const result = statement.run(...params);
          return { changes: toNumber(result.changes), lastInsertRowid: toNumber(result.lastInsertRowid) };
        },
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
      };
    },
    close: () => connection.close(),
  };
}

async function wrapNodeSqlite(file: string): Promise<SqliteConnection> {
  const sqlite = await import("node:sqlite");
  const connection = new sqlite.DatabaseSync(file);
  return {
    exec: (sql) => connection.exec(sql),
    prepare: (sql) => {
      const statement = connection.prepare(sql);
      return {
        run: (...params) => {
          const result = statement.run(...params);
          return {
            changes: toNumber(result.changes as number | bigint),
            lastInsertRowid: toNumber((result.lastInsertRowid ?? 0) as number | bigint),
          };
        },
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
      };
    },
    close: () => connection.close(),
  };
}

function loadBetterSqlite(): BetterConstructor | undefined {
  const require = createRequire(import.meta.url);
  try {
    const loaded = require("better-sqlite3") as BetterConstructor | { default?: BetterConstructor };
    if (typeof loaded === "function") return loaded;
    return typeof loaded.default === "function" ? loaded.default : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Opens SQLite with a stable DAO-facing interface. better-sqlite3 is preferred
 * for synchronous performance; node:sqlite (Node 22+) is the zero-build
 * fallback and is exercised by the same SQL.
 */
export async function openDatabase(options: OpenDatabaseOptions): Promise<OpenedDatabase> {
  const driver = options.driver ?? "auto";

  if (driver !== "node:sqlite") {
    const Better = loadBetterSqlite();
    if (Better) {
      try {
        const connection = new Better(options.file);
        return { connection: wrapBetter(connection), driver: "better-sqlite3" };
      } catch (error) {
        if (driver === "better-sqlite3") {
          throw new Error(`better-sqlite3 failed to open ${options.file}: ${String(error)}`);
        }
      }
    } else if (driver === "better-sqlite3") {
      throw new Error(
        "better-sqlite3 is not installed. Run `pnpm add better-sqlite3` or set database.driver to auto/node-sqlite.",
      );
    }
  }

  try {
    return { connection: await wrapNodeSqlite(options.file), driver: "node:sqlite" };
  } catch (error) {
    throw new Error(`No usable SQLite driver (better-sqlite3 unavailable, node:sqlite failed): ${String(error)}`);
  }
}
