import { describe, test, expect } from "vitest";
import { getClientKey } from "../src/client-address";

describe("getClientKey", () => {
  test.each([
    ["203.0.113.7", "203.0.113.7"],
    // A server that listens on IPv6 gets IPv4 clients in this form
    ["::ffff:203.0.113.7", "203.0.113.7"],
    // Some proxies add the port to X-Forwarded-For
    ["203.0.113.7:50001", "203.0.113.7"],
    ["[2001:db8:1:2::1]:50001", "2001:db8:1:2::/64"]
  ])("%s is %s", (address, key) => {
    expect(getClientKey(address)).toBe(key);
  });

  test("addresses of one IPv6 network are one client", () => {
    const addresses = [
      "2001:db8:1:2::1", "2001:db8:1:2:3:4:5:6", "2001:0DB8:0001:0002:ffff::", "2001:db8:1:2::203.0.113.7", "2001:db8:1:2::1%eth0"
    ];
    expect(new Set(addresses.map(getClientKey))).toEqual(new Set(["2001:db8:1:2::/64"]));
    expect(getClientKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
  });

  test("a shortened address is expanded before it is cut", () => {
    expect(getClientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(getClientKey("::1")).toBe("0:0:0:0::/64");
    expect(getClientKey("::2:3:4:5:6:7:8")).toBe("0:2:3:4::/64");
  });

  test("anything else is used as is", () => {
    expect(getClientKey("unknown")).toBe("unknown");
    expect(getClientKey(undefined)).toBe("");
  });
});
