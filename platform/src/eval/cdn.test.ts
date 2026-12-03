// Ticket 3.30: the build eval's CDN and tile stand-in (./cdn.ts): how a CDN address is read as an npm package request.
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { AppFile } from "../../api/build/check.js";
import { fileFor, packageRequest, pickVersion, TILE_HOST, tilePng } from "./cdn.js";

const file = (path: string): AppFile => ({ path, kind: "file", bytes: new TextEncoder().encode(path) });

describe("packageRequest", () => {
  it("reads jsDelivr's, unpkg's and cdnjs's addresses, scoped packages included", () => {
    expect(packageRequest("https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js")).toEqual({ name: "leaflet", version: "1.9.4", path: "dist/leaflet.js", bySuffix: false });
    expect(packageRequest("https://unpkg.com/chart.js@4/dist/chart.umd.js")).toEqual({ name: "chart.js", version: "4", path: "dist/chart.umd.js", bySuffix: false });
    expect(packageRequest("https://unpkg.com/@turf/turf@7.1.0")).toEqual({ name: "@turf/turf", version: "7.1.0", path: "", bySuffix: false });
    expect(packageRequest("https://cdn.jsdelivr.net/npm/dayjs")).toEqual({ name: "dayjs", version: "", path: "", bySuffix: false });
    expect(packageRequest("https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js")).toEqual({ name: "chart.js", version: "4.4.1", path: "chart.umd.min.js", bySuffix: true });
    for (const other of ["https://cdn.jsdelivr.net/gh/user/repo/x.js", "https://example.org/npm/x@1/x.js", "not an address", "https://unpkg.com/..%2F@1/x"]) expect(packageRequest(other), other).toBeUndefined();
  });
});

describe("pickVersion", () => {
  const versions = ["3.9.1", "4.0.0", "4.4.1", "4.10.0", "5.0.0-beta.1"];
  it("takes an exact version, a tag, the highest of a prefix or a ^ range, and latest when none is given", () => {
    expect(pickVersion("4.4.1", versions, {})).toBe("4.4.1");
    expect(pickVersion("4", versions, {})).toBe("4.10.0");
    expect(pickVersion("^4.0.0", versions, {})).toBe("4.10.0");
    expect(pickVersion("4.4", versions, {})).toBe("4.4.1");
    expect(pickVersion("", versions, { latest: "4.10.0" })).toBe("4.10.0");
    expect(pickVersion("next", versions, { next: "5.0.0-beta.1" })).toBe("5.0.0-beta.1");
    expect(pickVersion("6", versions, {})).toBeUndefined();
  });
});

describe("fileFor", () => {
  const files = [file("package.json"), file("dist/leaflet.js"), file("dist/leaflet.css"), file("dist/images/marker-icon.png"), file("lib/index.js")];
  it("finds the path, the path without .min, the main file, and a cdnjs file by the end of its path", () => {
    const at = (path: string, bySuffix = false) => fileFor({ name: "leaflet", version: "1.9.4", path, bySuffix }, files, { main: "dist/leaflet-src.js", unpkg: "dist/leaflet.js" })?.path;
    expect(at("dist/leaflet.css")).toBe("dist/leaflet.css");
    expect(at("dist/leaflet.min.js")).toBe("dist/leaflet.js");
    expect(at("dist/leaflet")).toBe("dist/leaflet.js");
    expect(at("lib")).toBe("lib/index.js");
    expect(at("")).toBe("dist/leaflet.js");
    expect(at("leaflet.js", true)).toBe("dist/leaflet.js");
    expect(at("images/marker-icon.png", true)).toBe("dist/images/marker-icon.png");
    expect(at("dist/nothing.js")).toBeUndefined();
  });
});

describe("tiles", () => {
  it("answers OpenStreetMap's, Carto's and OpenTopoMap's tile hosts with a 256 x 256 PNG", () => {
    for (const host of ["tile.openstreetmap.org", "a.tile.openstreetmap.org", "b.basemaps.cartocdn.com", "tile.opentopomap.org"]) expect(TILE_HOST.test(host), host).toBe(true);
    for (const host of ["openstreetmap.org", "tile.openstreetmap.org.evil.example", "example.org"]) expect(TILE_HOST.test(host), host).toBe(false);
    const png = tilePng();
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([256, 256]);
    const length = png.readUInt32BE(33);
    expect(inflateSync(png.subarray(41, 41 + length)).length).toBe(256 * (1 + 256 * 3));
  });
});
