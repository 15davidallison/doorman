import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { type DocumentClient, DynamoStore } from "../src/dynamo.ts";

// DynamoStore against a fake document client: checks the requests it builds and how it reads the answers.
function fake(answer: (input: Record<string, unknown>) => unknown = () => ({})) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  const db = {
    async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      const a = answer(cmd.input);
      if (a instanceof Error) throw a;
      return a;
    },
  } as unknown as DocumentClient;
  return { store: new DynamoStore("t", db), sent };
}

const conditionFailed = () => Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" });

describe("DynamoStore", () => {
  test("update builds SET/REMOVE with the item-exists condition", async () => {
    const { store, sent } = fake();
    assert.equal(await store.update("P", "1", { name: "A", gone: undefined }), true);
    const i = sent[0].input;
    assert.equal(sent[0].name, "UpdateCommand");
    assert.equal(i.UpdateExpression, "SET #f0 = :v0 REMOVE #f1");
    assert.match(String(i.ConditionExpression), /^attribute_exists\(pk\) AND/);
  });

  test("update refuses empty fields before calling DynamoDB", async () => {
    const { store, sent } = fake();
    await assert.rejects(store.update("P", "1", {}), /no fields/);
    assert.equal(sent.length, 0);
  });

  test("conditions become condition expressions", async () => {
    const { store, sent } = fake();
    await store.update("PAIR", "C", { principalId: "x" }, { lacks: "principalId" });
    assert.match(String(sent[0].input.ConditionExpression), /attribute_not_exists\(#c\)$/);
    await store.delete("PHONE", "+1", { equals: { field: "principalId", value: "x" } });
    assert.match(String(sent[1].input.ConditionExpression), /#c = :c$/);
    assert.equal((sent[1].input.ExpressionAttributeValues as Record<string, unknown>)[":c"], "x");
    assert.equal(sent[1].input.ReturnValues, "ALL_OLD");
  });

  test("a failed condition is false / undefined, not an error", async () => {
    const { store } = fake(conditionFailed);
    assert.equal(await store.update("P", "1", { a: 1 }), false);
    assert.equal(await store.delete("P", "1", { has: "a" }), undefined);
  });

  test("delete returns the deleted item", async () => {
    const { store } = fake(() => ({ Attributes: { pk: "P", sk: "1", a: 1 } }));
    assert.deepEqual(await store.delete("P", "1"), { pk: "P", sk: "1", a: 1 });
  });
});
