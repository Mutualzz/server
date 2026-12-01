import type { IncomingMessage } from "http";
import { BlockList, isIP } from "node:net";

const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

const PRIVATE_RANGES = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

const addressFamily = (address: string) =>
  isIP(address) === 6 ? "ipv6" : "ipv4";

const createRangeList = (ranges: string[]) => {
  const list = new BlockList();
  for (const range of ranges) {
    const [network, prefix] = range.split("/");
    list.addSubnet(network, Number(prefix), addressFamily(network));
  }
  return list;
};

const cloudflareRanges = createRangeList(CLOUDFLARE_RANGES);
const privateRanges = createRangeList(PRIVATE_RANGES);

const normalizeAddress = (address: string | undefined) => {
  const trimmed = address?.trim().replace(/^::ffff:(?=\d+\.)/i, "") ?? "";
  return isIP(trimmed) ? trimmed : null;
};

const isInRanges = (ranges: BlockList, address: string) =>
  ranges.check(address, addressFamily(address));

const headerValue = (request: IncomingMessage, name: string) => {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(",") : (value ?? "");
};

export const getClientIp = (request: IncomingMessage): string | undefined => {
  const peer = normalizeAddress(request.socket.remoteAddress);
  if (!peer) return undefined;
  if (!isInRanges(privateRanges, peer)) return peer;

  const edge = headerValue(request, "x-forwarded-for")
    .split(",")
    .map((address) => normalizeAddress(address))
    .filter((address) => address !== null)
    .findLast((address) => !isInRanges(privateRanges, address));
  if (!edge) return peer;
  if (!isInRanges(cloudflareRanges, edge)) return edge;

  return normalizeAddress(headerValue(request, "cf-connecting-ip")) ?? edge;
};
