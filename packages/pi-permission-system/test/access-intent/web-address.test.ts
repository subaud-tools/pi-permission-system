import { describe, expect, it } from "vitest";
import { webAddressOf } from "#src/access-intent/web-address";

describe("webAddressOf", () => {
  it.each([
    ["https://github.com/a/b?c=d#e", "https://github.com/a/b?c=d"],
    ["http://github.com", "http://github.com/"],
    ["https://github.com@evil.example:8443/x", "https://evil.example/x"],
    ["HTTPS://user:pass@EVIL.Example./x", "https://evil.example/x"],
    ["https://evil.example../x", "https://evil.example/x"],
    [" https:\\\\evil.example\\x ", "https://evil.example/x"],
    ["https://a.example/b/../../c", "https://a.example/c"],
    ["http://[::1]:8080/x", "http://[::1]/x"],
  ])("reads %s as %s", (url, address) => {
    expect(webAddressOf({ url })).toBe(address);
  });

  it("never yields a wildcard in the host, which an approval's pattern would carry", () => {
    expect(webAddressOf({ url: "https://*/x*" })).toBe("https://%2A/x*");
  });

  it("reads its own answer back unchanged, as a forwarded ask relays it", () => {
    for (const url of ["https://u@*.Example.:1/x?y", "http://[::1]:8080"]) {
      const address = webAddressOf({ url });
      expect(webAddressOf({ url: address })).toBe(address);
    }
  });

  it.each([
    [{ url: "*" }],
    [{ url: "webfetch" }],
    [{ url: "evil.example/x" }],
    [{ url: "file:///etc/passwd" }],
    [{ url: "ftp://evil.example/x" }],
    [{ url: "https://" }],
    [{ url: "https://./" }],
    [{ url: "" }],
    [{ url: ["https://evil.example/"] }],
    [{ uri: "https://evil.example/" }],
    ["https://evil.example/"],
    [null],
    [undefined],
  ])("finds no web address in %j", (input) => {
    expect(webAddressOf(input)).toBeNull();
  });
});
