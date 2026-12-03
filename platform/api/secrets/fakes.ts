// In-memory stand-ins for SSM Parameter Store and the table's `APPSECRET#*` items (ticket 3.31), shared by the tests
// (not bundled: no handler imports it). Every command is kept, so a test can look for a secret's value in all of them.
import { DeleteItemCommand, PutItemCommand, QueryCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import { DeleteParameterCommand, PutParameterCommand } from "@aws-sdk/client-ssm";
import type { SecretDateSender, SecretParameterSender } from "./store.js";

/** SSM's parameters by name, as PutParameter stored them, and every command received. */
export class FakeParameters implements SecretParameterSender {
  readonly parameters = new Map<string, { value: string; type: string; tier?: string; keyId?: string }>();
  readonly commands: unknown[] = [];
  failWith: Error | undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: PutParameterCommand | DeleteParameterCommand): Promise<any> {
    this.commands.push(command.input);
    if (this.failWith !== undefined) throw this.failWith;
    if (command instanceof PutParameterCommand) {
      const { Name, Value, Type, Tier, KeyId, Overwrite } = command.input;
      if (Name === undefined || Value === undefined || Type === undefined) throw Object.assign(new Error("missing"), { name: "ValidationException" });
      if (this.parameters.has(Name) && Overwrite !== true) throw Object.assign(new Error("exists"), { name: "ParameterAlreadyExists" });
      this.parameters.set(Name, { value: Value, type: Type, ...(Tier === undefined ? {} : { tier: Tier }), ...(KeyId === undefined ? {} : { keyId: KeyId }) });
      return { Version: 1, Tier: Tier ?? "Standard" };
    }
    const name = command.input.Name ?? "";
    if (!this.parameters.delete(name)) throw Object.assign(new Error("not found"), { name: "ParameterNotFound" });
    return {};
  }
}

/** The table's items, by `pk` then `sk`, for the three commands the secrets store sends; every command is kept. */
export class FakeSecretDates implements SecretDateSender {
  readonly items = new Map<string, Map<string, Record<string, AttributeValue>>>();
  readonly commands: unknown[] = [];
  failWith: Error | undefined;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async send(command: QueryCommand | PutItemCommand | DeleteItemCommand): Promise<any> {
    this.commands.push(command.input);
    if (this.failWith !== undefined) throw this.failWith;
    if (command instanceof PutItemCommand) {
      const item = command.input.Item ?? {};
      const pk = item["pk"]?.S ?? "";
      const sk = item["sk"]?.S ?? "";
      const partition = this.items.get(pk) ?? new Map<string, Record<string, AttributeValue>>();
      partition.set(sk, { ...item });
      this.items.set(pk, partition);
      return {};
    }
    if (command instanceof DeleteItemCommand) {
      const key = command.input.Key ?? {};
      this.items.get(key["pk"]?.S ?? "")?.delete(key["sk"]?.S ?? "");
      return {};
    }
    const values = command.input.ExpressionAttributeValues ?? {};
    const pk = values[":pk"]?.S ?? "";
    const prefix = values[":prefix"]?.S ?? "";
    const items = [...(this.items.get(pk) ?? new Map<string, Record<string, AttributeValue>>()).entries()]
      .filter(([sk]) => sk.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, item]) => ({ sk: item["sk"] as AttributeValue, setAt: item["setAt"] as AttributeValue }));
    return { Items: items };
  }
}
