export class PostgresStorageLocked extends Error {
  readonly schema: string;
  readonly harnessId: string;

  constructor(schema: string, harnessId: string) {
    super(
      `PostgresStorage writer lease is already held for harness "${harnessId}" in schema "${schema}"`,
    );
    this.name = "PostgresStorageLocked";
    this.schema = schema;
    this.harnessId = harnessId;
  }
}

export class PostgresStorageLeaseLostError extends Error {
  readonly schema: string;
  readonly harnessId: string;
  readonly fencingToken: number;

  constructor(schema: string, harnessId: string, fencingToken: number) {
    super(
      `PostgresStorage writer lease was lost or fenced for harness "${harnessId}" in schema "${schema}" (fencingToken=${fencingToken})`,
    );
    this.name = "PostgresStorageLeaseLostError";
    this.schema = schema;
    this.harnessId = harnessId;
    this.fencingToken = fencingToken;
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
