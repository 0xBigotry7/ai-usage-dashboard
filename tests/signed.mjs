import { localKey, signature } from "../collector/local-key.mjs";

// What the Mac app adds to a request that changes something (URLRequest.sign).
export const signed = async (HOME, url, body = "") =>
  ({ "x-usage-hub-signature": signature(await localKey({ HOME }), { method: "POST", url }, body) });
