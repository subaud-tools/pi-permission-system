import { toRecord } from "#src/value-guards";

/**
 * The web address a tool's input asks for, as a rule about a website matches
 * it: `<scheme>://<host><path and query>`, or `null` when the input has no
 * text `url` that is an `http` or `https` address.
 *
 * The host is the one `new URL` reads, so a user name, a port, capitals, or a
 * dot at the end cannot make it look like another. A `*` in the host is
 * percent-encoded, because an approval's pattern is built from the host and
 * would otherwise cover every site. The answer reads back as itself, so a
 * forwarded ask can relay it.
 */
export function webAddressOf(input: unknown): string | null {
  const { url } = toRecord(input);
  if (typeof url !== "string" || !URL.canParse(url)) return null;
  const { protocol, hostname, pathname, search } = new URL(url);
  if (protocol !== "http:" && protocol !== "https:") return null;
  const host = hostname.replace(/\.+$/, "").replaceAll("*", "%2A");
  return host === "" ? null : `${protocol}//${host}${pathname}${search}`;
}
