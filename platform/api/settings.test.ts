// Ticket 3.31: an app's secret parameter path is built only from a nickname and a name that follow their rules, so no
// caller (the secrets function, the reset command) can reach a parameter outside the app's own folder.
import { describe, expect, it } from "vitest";
import { appSecretFolder, appSecretParameter } from "./settings.js";

describe("appSecretParameter and appSecretFolder (ticket 3.31)", () => {
  it("builds the lower-cased app folder and the name under it", () => {
    expect(appSecretFolder("Ada-2")).toBe("/ssd-workshop/apps/ada-2");
    expect(appSecretParameter("Ada-2", "WEATHER_KEY")).toBe("/ssd-workshop/apps/ada-2/WEATHER_KEY");
  });

  it.each(["", "ab", "../bob", "ada/bob", "ada bob", "a".repeat(21), "Adà"])("throws on the nickname %j", (nickname) => {
    expect(() => appSecretFolder(nickname)).toThrow("Not a nickname");
    expect(() => appSecretParameter(nickname, "WEATHER_KEY")).toThrow("Not a nickname");
  });

  it.each(["", "weather_key", "1KEY", "KEY/../X", "../KEY", "KEY-1", "K".repeat(65)])("throws on the name %j", (name) => {
    expect(() => appSecretParameter("Ada", name)).toThrow("Not a secret name");
  });
});
