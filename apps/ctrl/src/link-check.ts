import dns from "node:dns";
import https from "node:https";
import net from "node:net";

const PRIVATE = new net.BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) PRIVATE.addSubnet(address, bits, "ipv4");

/** True for an address on the public internet. Only global IPv6 addresses (2000::/3) count, without the forms that contain an IPv4 address. */
export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !PRIVATE.check(address, "ipv4");
  return /^[23][0-9a-f]{3}:/i.test(address) && !/^(2002:|2001:0{0,4}:)/i.test(address);
}

/** Checks each address that the connection really uses, so a DNS answer that changes later cannot pass. */
const publicLookup: net.LookupFunction = (host, options, callback) => {
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const allowed = addresses.filter((a) => isPublicAddress(a.address));
    if (allowed.length === 0) return callback(new Error("not a public address"), "", 0);
    if (options.all) return callback(null, allowed);
    callback(null, allowed[0]!.address, allowed[0]!.family);
  });
};

function head(url: URL): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // Node does not call the lookup function for an address.
    if (net.isIP(host) && !isPublicAddress(host)) return reject(new Error("not a public address"));
    const req = https.request(url, { method: "HEAD", lookup: publicLookup, timeout: 5_000, headers: { "User-Agent": "nightshift-link-check" } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode ?? 0, location: res.headers.location });
    });
    req.on("timeout", () => req.destroy(new Error("no answer in 5 s")));
    req.on("error", reject);
    req.end();
  });
}

export type LinkCheck = (url: string) => Promise<{ ok: boolean; status: number | string }>;

/** The link comes from an agent, so this request must not reach a private address, also not through a redirect. */
export const checkLink: LinkCheck = async (link) => {
  try {
    let url = new URL(link);
    for (let hop = 0; hop < 5; hop += 1) {
      if (url.protocol !== "https:") return { ok: false, status: "not HTTPS" };
      const { status, location } = await head(url);
      if (status >= 300 && status < 400 && location) {
        url = new URL(location, url);
        continue;
      }
      // Some sites refuse HEAD requests or automatic clients, but the page exists.
      return { ok: (status >= 200 && status < 300) || [401, 403, 405, 429].includes(status), status };
    }
    return { ok: false, status: "too many redirects" };
  } catch (err) {
    return { ok: false, status: err instanceof Error ? err.message : String(err) };
  }
};
