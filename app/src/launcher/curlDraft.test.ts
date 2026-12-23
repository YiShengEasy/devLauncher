import { describe, expect, it } from "vitest";
import { curlDraft } from "./curlDraft";

describe("cURL draft import", () => {
  it("keeps inline data and only accepts content negotiation headers", () => {
    const request = curlDraft(`curl 'https://example.org/path?a=1&b=2' -XPUT \\
      -H 'Authorization: Bearer omitted' -H "Cookie: omitted" -b 'omitted' \\
      --header='Content-Type: application/json' -H 'X-Custom: omitted' \\
      --data-raw '{"msg":"a b"}'`);
    expect(request).toMatchObject({
      method: "PUT", url: "https://example.org/path?a=1&b=2", bodyMode: "json",
      headers: [{ key: "content-type", value: "application/json", enabled: true }], body: '{"msg":"a b"}',
    });
    expect(JSON.stringify(request)).not.toContain("omitted");
  });

  it("recognizes GET, HEAD and implicit POST", () => {
    expect(curlDraft("curl https://example.org")?.method).toBe("GET");
    expect(curlDraft("curl -I https://example.org")?.method).toBe("HEAD");
    expect(curlDraft("curl --json '{}' https://example.org")?.method).toBe("POST");
  });

  it.each(["-d @file", "--upload-file f", "https://another.org", "| cat", "; echo", "--data '", "-X OTHER"])(
    "rejects unsupported syntax %s", extra => expect(curlDraft("curl https://example.org " + extra)).toBeUndefined(),
  );
  it("rejects credentials and non-HTTP protocols", () => {
    expect(curlDraft("curl https://user:password@example.org")).toBeUndefined();
    expect(curlDraft("curl file:///tmp/request")).toBeUndefined();
  });
});
