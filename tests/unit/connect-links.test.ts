import { describe, expect, it } from "vitest";
import { connectLinkState, validateLogoDataUrl, LOGO_MAX_BYTES } from "@/lib/accounts/connect-links";

const base = { expires_at: new Date(Date.now() + 86400_000).toISOString(), revoked_at: null, max_uses: 1, uses: 0 };

describe("share link state", () => {
  it("is active until it is revoked, expires or is used up", () => {
    expect(connectLinkState(base)).toBe("active");
    expect(connectLinkState({ ...base, revoked_at: new Date().toISOString() })).toBe("revoked");
    expect(connectLinkState({ ...base, expires_at: new Date(Date.now() - 1000).toISOString() })).toBe("expired");
    expect(connectLinkState({ ...base, uses: 1 })).toBe("used_up");
    expect(connectLinkState({ ...base, max_uses: null, uses: 40 })).toBe("active");
  });
});

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

describe("workspace logo validation", () => {
  it("accepts real PNG and SVG files", () => {
    expect(validateLogoDataUrl(`data:image/png;base64,${b64(PNG)}`).ok).toBe(true);
    expect(validateLogoDataUrl(`data:image/svg+xml;base64,${b64('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')}`).ok).toBe(true);
  });
  it("rejects files whose bytes don't match the claimed type", () => {
    expect(validateLogoDataUrl(`data:image/png;base64,${b64("<svg></svg>")}`)).toMatchObject({ ok: false });
    expect(validateLogoDataUrl(`data:image/svg+xml;base64,${b64("<html><script>alert(1)</script>")}`)).toMatchObject({ ok: false });
  });
  it("rejects other types, empty and oversized files", () => {
    expect(validateLogoDataUrl(`data:text/html;base64,${b64("<p>")}`).ok).toBe(false);
    expect(validateLogoDataUrl("data:image/png;base64,").ok).toBe(false);
    const big = Buffer.concat([PNG, Buffer.alloc(LOGO_MAX_BYTES)]);
    expect(validateLogoDataUrl(`data:image/png;base64,${b64(big)}`)).toEqual({ ok: false, error: "Logos can be up to 256 KB." });
  });
});
