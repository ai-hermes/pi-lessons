export class PostgresStorageLocked extends Error {
  readonly schema: string;
  readonly prefix: string;

  constructor(schema: string, prefix: string) {
    super(
      `PostgresStorage writer lock is already held for schema "${schema}"${prefix ? ` (prefix "${prefix}")` : ""}`,
    );
    this.name = "PostgresStorageLocked";
    this.schema = schema;
    this.prefix = prefix;
  }
}

export class PostgresStorageReadOnlyError extends Error {
  constructor() {
    super("PostgresStorage was opened in readOnly mode");
    this.name = "PostgresStorageReadOnlyError";
  }
}

export class PostgresStorageClosedError extends Error {
  constructor() {
    super("PostgresStorage is closed");
    this.name = "PostgresStorageClosedError";
  }
}
