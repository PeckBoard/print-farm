import { describe, it, expect } from "vitest";
import { curlArgs, curlQuote, parseCurlMeta, needsCurl, pathOf, randomHex } from "../src/transport";
import { addressClass, curlTarget, hostPatternMatches, parseNetGrant, parseOrigin, listEntries, originString } from "../src/origins";

describe("curl transport", () => {
  it("routes only binary/file/multipart/insecure requests to curl", () => {
    expect(needsCurl({ method: "GET", url: "http://x/" })).toBe(false);
    expect(needsCurl({ method: "GET", url: "http://x/", binaryResponse: true })).toBe(true);
    expect(needsCurl({ method: "PUT", url: "http://x/", bodyFile: "/f" })).toBe(true);
    expect(needsCurl({ method: "GET", url: "https://x/", insecure: true })).toBe(true);
  });

  it("builds multipart args with a sanitised filename; headers only in the config file", () => {
    const { args, files } = curlArgs(
      {
        method: "post",
        url: "http://h/server/files/upload",
        headers: { "X-Api-Key": "k-secret" },
        form: { fields: { root: "gcodes" }, file: { field: "file", path: "/s/f1.gcode", filename: 'a;b"c.gcode' } },
        timeoutSecs: 300,
        insecure: true,
      },
      "http://h:80/server/files/upload",
    );
    expect(args).toEqual([
      "-q", "-sS", "-X", "POST", "-m", "300", "-k",
      "--form-string", "root=gcodes",
      "-F", "file=@/s/f1.gcode;filename=a_b_c.gcode",
      "-K", "{{file:cfg}}",
      "--url", "http://h:80/server/files/upload",
    ]);
    expect(files).toEqual({ cfg: 'header = "X-Api-Key: k-secret"\n' });
    expect(args.join(" ")).not.toContain("k-secret");
  });

  it("streams a body file; digest credentials and text bodies stay out of argv", () => {
    const a = curlArgs({ method: "PUT", url: "http://h/x", bodyFile: "/s/f", digest: { user: "maker", pass: 'p"w\\x' } }, "http://h:80/x");
    expect(a.args[a.args.indexOf("--data-binary") + 1]).toBe("@/s/f");
    expect(a.args).not.toContain("-u");
    expect(a.args.join(" ")).not.toContain("maker");
    expect(a.files.cfg).toBe('digest\nuser = "maker:p\\"w\\\\x"\n');
    const b = curlArgs({ method: "POST", url: "https://h/api", body: '{"token":"t"}', insecure: true }, "https://h:443/api");
    expect(b.files).toEqual({ body: '{"token":"t"}' });
    expect(b.args[b.args.indexOf("--data-binary") + 1]).toBe("@{{file:body}}");
    expect(b.args).not.toContain("-K");
  });

  it("refuses line breaks and bad header names in the config file", () => {
    expect(() => curlQuote("a\nb")).toThrow(/line break/);
    expect(() => curlArgs({ method: "GET", url: "http://h/", headers: { "X\nY": "1" } }, "http://h:80/")).toThrow(/header name/);
  });

  it("parses curl's -w meta line", () => {
    expect(parseCurlMeta("PFMETA 200 application/json")).toEqual({ status: 200, contentType: "application/json" });
    expect(parseCurlMeta("PFMETA 200 image/jpeg\n")).toEqual({ status: 200, contentType: "image/jpeg" });
    expect(parseCurlMeta("PFMETA 000 ")).toEqual({ status: 0, contentType: undefined });
    expect(() => parseCurlMeta("garbage")).toThrow(/unexpected/);
  });

  it("makes Digest cnonces from the CSPRNG", () => {
    const a = randomHex(16);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(randomHex(16)).not.toBe(a);
  });

  it("extracts the digest uri", () => {
    expect(pathOf("http://h:80/api/v1/status?x=1")).toBe("/api/v1/status?x=1");
    expect(pathOf("http://h")).toBe("/");
  });
});

describe("printer addresses (curl targets)", () => {
  const origins = ["http://192.168.1.50:7125", "https://Printer.LAN.", "http://[fd00::5]"];
  const full = {
    hosts: ["127.0.0.1:7781"],
    origins: origins.map((s) => originString(parseOrigin(s)!)),
    loopback: true,
    lan: true,
    exec_network: true,
    network_programs: ["curl"],
    all_programs_network: false,
  };
  const granted = parseNetGrant(full);

  it("parses origins like Peckboard's origin settings", () => {
    expect(parseOrigin("http://192.168.1.50:7125/")).toEqual({ scheme: "http", host: "192.168.1.50", port: 7125 });
    expect(parseOrigin("HTTPS://Printer.LAN./ignored/path")).toEqual({ scheme: "https", host: "printer.lan", port: 443 });
    expect(parseOrigin("http://[FD00::5]")).toEqual({ scheme: "http", host: "fd00::5", port: 80 });
    for (const bad of ["ftp://h", "http://", "http://u:p@h", "192.168.1.50", "http://h:0", "http://h:99999", "http://h h"]) expect(parseOrigin(bad)).toBeNull();
    expect(originString(parseOrigin("http://[fd00::5]:8080")!)).toBe("http://[fd00::5]:8080");
  });

  it("reads string_list and key_value_list values", () => {
    expect(listEntries([" http://a ", "", "http://b"])).toEqual(["http://a", "http://b"]);
    expect(listEntries([{ key: "mk4", value: "http://c" }])).toEqual(["http://c"]);
    expect(listEntries({ mk4: "http://d" })).toEqual(["http://d"]);
    expect(listEntries(null)).toEqual([]);
  });
  it("rebuilds the target from the granted origin it matched", () => {
    expect(curlTarget("http://192.168.1.50:7125/server/files/upload", granted)).toBe("http://192.168.1.50:7125/server/files/upload");
    expect(curlTarget("https://printer.lan/api/files?x=1#frag", granted)).toBe("https://printer.lan:443/api/files?x=1");
    expect(curlTarget("http://[fd00::5]:80", granted)).toBe("http://[fd00::5]:80/");
    // A granted host pattern (print-bridge's default address).
    expect(curlTarget("http://127.0.0.1:7781/health", granted)).toBe("http://127.0.0.1:7781/health");
  });

  it("refuses every other target before curl runs", () => {
    for (const url of [
      "http://192.168.1.51:7125/x", // another host
      "http://192.168.1.50:7126/x", // another port
      "https://192.168.1.50:7125/x", // another scheme
      "http://127.0.0.1:3344/api/plugins", // Peckboard itself
    ]) expect(() => curlTarget(url, granted)).toThrow(/not one of Print Farm's printer addresses/);
    for (const url of ["file:///etc/passwd", "http://x@192.168.1.50:7125/", "http://192.168.1.50:7125@evil/", "gopher://192.168.1.50:7125/", "http://192.168.1.50:7125/a b"]) {
      expect(() => curlTarget(url, granted)).toThrow();
    }
  });

  it("follows the grant, not the setting: a listed address the operator left out is refused", () => {
    const listed = origins.map((s) => parseOrigin(s)!);
    const unticked = parseNetGrant({ ...full, origins: [] });
    expect(() => curlTarget("http://192.168.1.50:7125/x", unticked, listed)).toThrow(
      /http:\/\/192\.168\.1\.50:7125 is listed in Printer addresses but not in Print Farm's grant .*\(curl was not run\)/,
    );
    // Not listed at all: the usual hint.
    expect(() => curlTarget("http://192.168.1.99/x", unticked, listed)).toThrow(/not one of Print Farm's printer addresses/);
    // A refused plugin (empty grant) reaches nothing.
    expect(() => curlTarget("http://127.0.0.1:7781/health", parseNetGrant({}), listed)).toThrow(/not one of/);
    expect(() => curlTarget("http://192.168.1.50:7125/x", parseNetGrant(null), listed)).toThrow(/not in Print Farm's grant/);
  });

  it("applies the granted address classes and curl's network grant", () => {
    expect(() => curlTarget("http://192.168.1.50:7125/x", parseNetGrant({ ...full, lan: false }))).toThrow(/local network .* LAN access/);
    expect(() => curlTarget("http://[fd00::5]/x", parseNetGrant({ ...full, lan: false }))).toThrow(/LAN access/);
    expect(() => curlTarget("http://127.0.0.1:7781/x", parseNetGrant({ ...full, loopback: false }))).toThrow(/loopback/);
    // A DNS name is classed by Peckboard's resolver only (brokered HTTP); curl gets it.
    expect(curlTarget("https://printer.lan/x", parseNetGrant({ ...full, lan: false }))).toBe("https://printer.lan:443/x");
    for (const g of [{ ...full, exec_network: false }, { ...full, network_programs: [] }]) {
      expect(() => curlTarget("http://192.168.1.50:7125/x", parseNetGrant(g))).toThrow(/does not let curl reach the network/);
    }
    expect(curlTarget("http://192.168.1.50:7125/x", parseNetGrant({ ...full, network_programs: [], all_programs_network: true }))).toBe(
      "http://192.168.1.50:7125/x",
    );
  });

  it("matches host patterns and address classes like Peckboard's guard", () => {
    expect(hostPatternMatches("127.0.0.1:7781", "127.0.0.1", 7781)).toBe(true);
    expect(hostPatternMatches("127.0.0.1:7781", "127.0.0.1", 7782)).toBe(false);
    expect(hostPatternMatches("printer.lan", "printer.lan", 8080)).toBe(true);
    expect(hostPatternMatches("*.example.org", "a.example.org", 443)).toBe(true);
    expect(hostPatternMatches("*.example.org", "example.org", 443)).toBe(false);
    expect(hostPatternMatches("[fd00::5]:80", "fd00::5", 80)).toBe(true);
    expect(hostPatternMatches("*", "anything", 1)).toBe(true);
    expect(addressClass("127.0.0.2")).toBe("loopback");
    expect(addressClass("::1")).toBe("loopback");
    expect(addressClass("172.20.1.1")).toBe("lan");
    expect(addressClass("100.64.0.1")).toBe("lan");
    expect(addressClass("fe80::1")).toBe("lan");
    expect(addressClass("::ffff:192.168.0.1")).toBe("lan");
    expect(addressClass("93.184.216.34")).toBeNull();
    expect(addressClass("printer.lan")).toBeNull();
  });

  it("reads a granted_network reply, anything missing as not granted", () => {
    expect(parseNetGrant({ origins: ["http://a:1", "bad", 5], hosts: "x" })).toEqual({
      hosts: [],
      origins: [{ scheme: "http", host: "a", port: 1 }],
      loopback: false,
      lan: false,
      exec_network: false,
      network_programs: [],
      all_programs_network: false,
    });
  });
});