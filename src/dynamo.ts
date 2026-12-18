import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { type Item, isLive, type Store } from "./store.ts";

/**
 * The table doorman expects, as arguments for SST's `sst.aws.Dynamo`. Every app uses this same shape, so one release
 * of doorman can read every app's table.
 *
 *   const auth = new sst.aws.Dynamo("Doorman", doormanTable);
 */
export const doormanTable = {
  fields: { pk: "string", sk: "string" },
  primaryIndex: { hashKey: "pk", rangeKey: "sk" },
  ttl: "expires",
} as const;

const conditionFailed = (e: unknown) => (e as Error).name === "ConditionalCheckFailedException";

/** The production store: one DynamoDB table shaped like `doormanTable`. */
export class DynamoStore implements Store {
  private db: DynamoDBDocumentClient;
  private table: string;

  constructor(table: string, client: DynamoDBClient = new DynamoDBClient({})) {
    this.table = table;
    this.db = DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } });
  }

  async get(pk: string, sk: string) {
    const r = await this.db.send(new GetCommand({ TableName: this.table, Key: { pk, sk }, ConsistentRead: true }));
    const i = r.Item as Item | undefined;
    return isLive(i, Date.now()) ? i : undefined;
  }

  async put(item: Item, opts?: { ifAbsent?: boolean }) {
    try {
      await this.db.send(
        new PutCommand({
          TableName: this.table,
          Item: item,
          // "absent" includes an expired item that TTL hasn't deleted yet
          ...(opts?.ifAbsent && {
            ConditionExpression: "attribute_not_exists(pk) OR (attribute_exists(expires) AND expires < :now)",
            ExpressionAttributeValues: { ":now": Math.floor(Date.now() / 1000) },
          }),
        }),
      );
      return true;
    } catch (e) {
      if (conditionFailed(e)) return false;
      throw e;
    }
  }

  async update(pk: string, sk: string, fields: Record<string, unknown>) {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = { ":now": Math.floor(Date.now() / 1000) };
    const set: string[] = [];
    const remove: string[] = [];
    Object.entries(fields).forEach(([k, v], i) => {
      names[`#f${i}`] = k;
      if (v === undefined) remove.push(`#f${i}`);
      else {
        values[`:v${i}`] = v;
        set.push(`#f${i} = :v${i}`);
      }
    });
    try {
      await this.db.send(
        new UpdateCommand({
          TableName: this.table,
          Key: { pk, sk },
          UpdateExpression: [set.length && `SET ${set.join(", ")}`, remove.length && `REMOVE ${remove.join(", ")}`]
            .filter(Boolean)
            .join(" "),
          ExpressionAttributeNames: { ...names, "#exp": "expires" },
          ExpressionAttributeValues: values,
          ConditionExpression: "attribute_exists(pk) AND (attribute_not_exists(#exp) OR #exp >= :now)",
        }),
      );
      return true;
    } catch (e) {
      if (conditionFailed(e)) return false;
      throw e;
    }
  }

  async delete(pk: string, sk: string) {
    await this.db.send(new DeleteCommand({ TableName: this.table, Key: { pk, sk } }));
  }

  async query(pk: string) {
    const out: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await this.db.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: "pk = :pk",
          ExpressionAttributeValues: { ":pk": pk },
          ConsistentRead: true,
          ExclusiveStartKey: start,
        }),
      );
      const now = Date.now();
      for (const i of (r.Items ?? []) as Item[]) if (isLive(i, now)) out.push(i);
      start = r.LastEvaluatedKey;
    } while (start);
    return out;
  }

  async add(pk: string, sk: string, field: string, by: number, expires: number) {
    const r = await this.db.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { pk, sk },
        UpdateExpression: "ADD #f :by SET expires = if_not_exists(expires, :e)",
        ExpressionAttributeNames: { "#f": field },
        ExpressionAttributeValues: { ":by": by, ":e": expires },
        ReturnValues: "UPDATED_NEW",
      }),
    );
    return Number(r.Attributes?.[field] ?? by);
  }
}
