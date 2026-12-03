// Ticket 3.31: deleting an app's secrets, shared by `npm run participant -- reset` and `npm run -s allowlist -- remove`.
// Values are SSM SecureString parameters `/ssd-workshop/apps/<lower-cased nickname>/<NAME>`, listed by their metadata
// only (DescribeParameters returns names and dates, never a value); their "set on" dates are `APPSECRET#<nick>` items.
// Both commands run with Franck's own AWS credentials. Nothing here reads or prints a value.
import { DeleteParametersCommand, DescribeParametersCommand, type SSMClient } from "@aws-sdk/client-ssm";
import { appSecretFolder, appSecretParameter } from "../../api/settings.js";

/** The app's secrets in SSM (`/ssd-workshop/apps/<lower-cased nickname>/<NAME>`, SecureString). */
export interface AppSecretValues {
  /** The names of the app's parameters, from their metadata only (never a value). */
  list(nickname: string): Promise<string[]>;
  /** Deletes these parameters of the app (one already gone is fine). */
  remove(nickname: string, names: readonly string[]): Promise<void>;
}

/** The app's "set on" dates in the table (sort keys `SECRET#<NAME>` of `APPSECRET#<lower-cased nickname>`). */
export interface AppSecretDates {
  listAppSecrets(nickname: string): Promise<string[]>;
  deleteAppSecrets(nickname: string, sortKeys: readonly string[]): Promise<void>;
}

/**
 * Deletes every secret of the app: the values (SSM) first, then the dates (table), so a failure leaves at worst a date
 * without a value (shown as "Not set yet"), never a value without anything that lists it. Answers the names deleted.
 */
export async function deleteAppSecrets(nickname: string, values: AppSecretValues, dates: AppSecretDates): Promise<Set<string>> {
  const parameters = await values.list(nickname);
  await values.remove(nickname, parameters);
  const sortKeys = await dates.listAppSecrets(nickname);
  await dates.deleteAppSecrets(nickname, sortKeys);
  return new Set([...parameters, ...sortKeys.map((sk) => sk.replace(/^SECRET#/, ""))]);
}

/**
 * The real SSM side. DeleteParameters takes at most 10 names per call. Every path goes through appSecretFolder and
 * appSecretParameter, which throw on a nickname or a name that breaks its rule (no path outside the app's folder).
 */
export function ssmAppSecrets(ssm: SSMClient): AppSecretValues {
  return {
    list: async (nickname) => {
      const folder = appSecretFolder(nickname);
      const names: string[] = [];
      let nextToken: string | undefined;
      do {
        const page = await ssm.send(
          new DescribeParametersCommand({
            ParameterFilters: [{ Key: "Path", Option: "OneLevel", Values: [folder] }],
            MaxResults: 50,
            NextToken: nextToken,
          }),
        );
        for (const parameter of page.Parameters ?? []) {
          const name = parameter.Name?.split("/").pop();
          if (name !== undefined && name !== "") names.push(name);
        }
        nextToken = page.NextToken;
      } while (nextToken !== undefined);
      return names;
    },
    remove: async (nickname, names) => {
      for (let i = 0; i < names.length; i += 10) {
        await ssm.send(new DeleteParametersCommand({ Names: names.slice(i, i + 10).map((name) => appSecretParameter(nickname, name)) }));
      }
    },
  };
}
