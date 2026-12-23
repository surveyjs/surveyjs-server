import { isIPv4, isIPv6 } from "net";

/**
 * Returns the key by which the request limits recognize a client.
 *
 * A client on IPv6 usually has a whole /64 network and can take a new address for each request,
 * so all addresses of such a network are one client.
 */
export function getClientKey(address: string | undefined): string {
  // Some proxies add the port: 203.0.113.7:50001, [2001:db8::1]:50001
  const withPort = /^\[(.+)\](?::\d+)?$|^([\d.]+):\d+$/.exec(address || "");
  const host = (withPort ? withPort[1] || withPort[2] : address || "").replace(/^::ffff:(?=[\d.]+$)/i, "");
  if (isIPv4(host) || !isIPv6(host)) return host;
  return getNetwork(host) + "::/64";
}

function getNetwork(address: string): string {
  // A zone (%eth0) and an IPv4 address at the end don't belong to the network part
  const [head, tail] = address.replace(/%.*$/, "").replace(/[\d.]+\.\d+$/, "0:0").split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const zeros = new Array(8 - left.length - right.length).fill("0");
  return [...left, ...zeros, ...right].slice(0, 4).map(group => parseInt(group, 16).toString(16)).join(":");
}
