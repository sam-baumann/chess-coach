/**
 * Whether a connection may use the hub: this machine, or the configured proxy.
 * Takes the socket's address, never a forwarded header, which anyone can write.
 */
export function isAllowedClient(address: string | undefined, proxy: string | null): boolean {
  if (!address) return false;
  const ip = address.replace(/^::ffff:/, "");
  return ip === "::1" || /^127\.\d+\.\d+\.\d+$/.test(ip) || (proxy !== null && ip === proxy);
}
