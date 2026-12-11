export class PostgresStorageLocked extends Error {
  readonly schema: string;

  constructor(schema: string) {
    super(`PostgresStorage writer lock is already held for schema "${schema}"`);
    this.name = "PostgresStorageLocked";
    this.schema = schema;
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
