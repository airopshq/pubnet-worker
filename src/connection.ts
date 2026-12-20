/**
 * PUBNET_CONNECTION: one value from PubNet Setup that carries every setting, so a publisher pastes
 * one secret instead of four or five. It is `pubnet1_` plus base64url JSON:
 *   { "u": ingest URL, "i": install ID, "t": connection token, "k"?: config public key, "p"?: pass secret }
 * The separate PUBNET_* variables still work. When both are set, the values inside PUBNET_CONNECTION win.
 */
export const CONNECTION_PREFIX = "pubnet1_";

export interface ConnectionVars {
  PUBNET_INGEST_URL?: string;
  PUBNET_INSTALL_ID?: string;
  PUBNET_INGEST_TOKEN?: string;
  PUBNET_CONFIG_PUBLIC_KEY?: string;
  PUBNET_PASS_SECRET?: string;
}

function decodeBase64Url(text: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  } catch {
    return null;
  }
}

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined);

/** The settings inside a PUBNET_CONNECTION value, or nothing when it is absent or malformed. */
export function connectionVars(value: string | undefined | null): ConnectionVars {
  const raw = value?.trim();
  if (!raw?.startsWith(CONNECTION_PREFIX)) return {};
  const json = decodeBase64Url(raw.slice(CONNECTION_PREFIX.length));
  if (!json) return {};
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json);
  } catch {
    return {};
  }
  const url = str(data.u, 500);
  const installId = str(data.i, 64);
  const token = str(data.t, 200);
  if (!url || !/^https?:\/\//.test(url) || !installId?.startsWith("ins_") || !token) return {};
  const vars: ConnectionVars = { PUBNET_INGEST_URL: url, PUBNET_INSTALL_ID: installId, PUBNET_INGEST_TOKEN: token };
  const key = str(data.k, 500);
  const pass = str(data.p, 200);
  if (key) vars.PUBNET_CONFIG_PUBLIC_KEY = key;
  if (pass) vars.PUBNET_PASS_SECRET = pass;
  return vars;
}
