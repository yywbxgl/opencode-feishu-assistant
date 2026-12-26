import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export type SqlValue = string | number | bigint | Uint8Array | null;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: SqlValue[]): RunResult;
  get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SqlValue[]): T[];
}

export interface SqliteDatabase {
  readonly driver: "bun:sqlite" | "node:sqlite";
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  transaction<T>(fn: () => T): T;
  close(): void;
}

interface RawStatement {
  run(...params: SqlValue[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | void;
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
}

interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
}

const require = createRequire(import.meta.url);

function isBunRuntime(): boolean {
  return typeof (globalThis as Record<string, unknown>).Bun !== "undefined";
}

function wrapStatement(stmt: RawStatement): SqliteStatement {
  return {
    run(...params: SqlValue[]): RunResult {
      const res = stmt.run(...params);
      return {
        changes: Number(res?.changes ?? 0),
        lastInsertRowid: res?.lastInsertRowid ?? 0,
      };
    },
    get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined {
      const row = stmt.get(...params);
      if (row === null || row === undefined) return undefined;
      return row as T;
    },
    all<T = Record<string, unknown>>(...params: SqlValue[]): T[] {
      const rows = stmt.all(...params);
      return (rows ?? []) as T[];
    },
  };
}

export function openSqliteDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  let rawDb: RawDatabase;
  let driver: "bun:sqlite" | "node:sqlite";

  if (isBunRuntime()) {
    const bunSqlite = require("bun:sqlite") as {
      Database: new (filename: string, options?: { create?: boolean }) => RawDatabase;
    };
    rawDb = new bunSqlite.Database(dbPath, { create: true });
    driver = "bun:sqlite";
  } else {
    const nodeSqlite = require("node:sqlite") as {
      DatabaseSync: new (filename: string) => RawDatabase;
    };
    rawDb = new nodeSqlite.DatabaseSync(dbPath);
    driver = "node:sqlite";
  }

  rawDb.exec("PRAGMA journal_mode = WAL;");
  rawDb.exec("PRAGMA busy_timeout = 5000;");
  rawDb.exec("PRAGMA foreign_keys = ON;");
  rawDb.exec("PRAGMA synchronous = NORMAL;");

  return {
    driver,
    exec(sql: string): void {
      rawDb.exec(sql);
    },
    prepare(sql: string): SqliteStatement {
      return wrapStatement(rawDb.prepare(sql));
    },
    transaction<T>(fn: () => T): T {
      rawDb.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn();
        rawDb.exec("COMMIT;");
        return result;
      } catch (err) {
        try {
          rawDb.exec("ROLLBACK;");
        } catch {
          // ignore secondary rollback failure
        }
        throw err;
      }
    },
    close(): void {
      rawDb.close();
    },
  };
}
