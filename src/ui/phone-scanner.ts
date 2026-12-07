// The camera, behind the shape the controller needs.
//
// `remodex-scanner` is an nshm: it shows the system's scanner and resolves with
// the first code it reads. The controller only wants the text, and tests want
// to answer without a camera, so the plugin sits behind this interface.

import { Scanner } from "remodex-scanner";

import { PAIRING_SCAN_TIMEOUT_MS } from "./phone-scan";

export interface PairingScanner {
  /** Shows the scanner and resolves with the first code read. */
  scan(): Promise<string>;
  /** Whether this device can scan at all. */
  available(): Promise<boolean>;
  /** Reads a code from picture bytes (a screenshot); `null` when there is none. */
  readImage(bytes: Uint8Array): Promise<string | null>;
}

/** The phone's camera, through `remodex-scanner`. */
export function nativePairingScanner(): PairingScanner {
  return {
    async scan() {
      const result = await Scanner.scan({ timeoutMs: PAIRING_SCAN_TIMEOUT_MS });
      return result.text;
    },
    available: () => Scanner.available(),
    async readImage(bytes) {
      const result = Scanner.decode(bytes);
      return result ? result.text : null;
    },
  };
}
