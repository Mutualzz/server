import { lookup as lookupCallback } from "node:dns";
import dns from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.google",
]);

const BLOCKED_IPV4_RANGES = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

const BLOCKED_IPV6_RANGES = [
  "::/96",
  "::ffff:0:0/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "2002::/16",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
];

const createBlockList = (ranges: string[], family: "ipv4" | "ipv6") => {
  const list = new BlockList();
  for (const range of ranges) {
    const [network, prefix] = range.split("/");
    list.addSubnet(network, Number(prefix), family);
  }
  return list;
};

const blockedIPv4 = createBlockList(BLOCKED_IPV4_RANGES, "ipv4");
const blockedIPv6 = createBlockList(BLOCKED_IPV6_RANGES, "ipv6");

const isBlockedAddress = (address: string) => {
  const family = isIP(address);
  if (family === 4) return blockedIPv4.check(address, "ipv4");
  if (family === 6) return blockedIPv6.check(address, "ipv6");
  return false;
};

export const safeLookup: LookupFunction = (hostname, options, callback) => {
  lookupCallback(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) {
      callback(error, "");
      return;
    }

    if (
      addresses.length === 0 ||
      addresses.some(({ address }) => isBlockedAddress(address))
    ) {
      callback(new Error(`Blocked address for ${hostname}`), "");
      return;
    }

    if (options.all) {
      callback(null, addresses);
      return;
    }

    callback(null, addresses[0].address, addresses[0].family);
  });
};

const normalizeHostname = (hostname: string) =>
  hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

export const isSafeFetchUrl = (urlString: string) => {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;

  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) return false;
  if (BLOCKED_HOSTNAMES.has(hostname)) return false;
  if (hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
    return false;
  }

  return !isBlockedAddress(hostname);
};

export const isSafeFetchUrlAsync = async (urlString: string) => {
  if (!isSafeFetchUrl(urlString)) return false;

  const hostname = normalizeHostname(new URL(urlString).hostname);

  try {
    const addresses = await dns.lookup(hostname, { all: true });
    return (
      addresses.length > 0 &&
      addresses.every(
        ({ address }) => isIP(address) !== 0 && !isBlockedAddress(address),
      )
    );
  } catch {
    return false;
  }
};
