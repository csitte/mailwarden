import { describe, it, expect } from "vitest";
import type { gmail_v1 } from "@googleapis/gmail";
import { Gmail } from "../src/gmail.js";
import { gmailWebLink } from "../src/weblink.js";

describe("gmailWebLink (pure)", () => {
  it("opens the thread in the named account", () => {
    expect(gmailWebLink("18c3f2a9b4d5e6f7", "me@mail.test-domain.com")).toBe(
      "https://mail.google.com/mail/?authuser=me%40mail.test-domain.com#all/18c3f2a9b4d5e6f7",
    );
  });

  it("encodes an address that carries URL syntax", () => {
    expect(gmailWebLink("abc123", "first+tag@mail.test-domain.com")).toBe(
      "https://mail.google.com/mail/?authuser=first%2Btag%40mail.test-domain.com#all/abc123",
    );
  });

  it("links an address whose domain only contains the word example", () => {
    expect(gmailWebLink("abc123", "me@example-shop.com")).toMatch(/authuser=me%40example-shop.com/);
    expect(gmailWebLink("abc123", "me@myexample.com")).toMatch(/authuser=me%40myexample.com/);
  });

  it("writes the id in lower case, as the API does", () => {
    expect(gmailWebLink("18C3F2A9", "me@mail.test-domain.com")).toMatch(/#all\/18c3f2a9$/);
  });

  // Without the address a multi-account browser opens whichever account signed in first, and the
  // link then reports the conversation as missing: no link is better than that one.
  it.each([[null], [undefined], [""], ["not-an-address"]])("gives no link without an address (%s)", (address) => {
    expect(gmailWebLink("abc123", address)).toBeUndefined();
  });

  it.each([["you@example.com"], ["a@b.test"], ["x@y.invalid"], ["me@host.localhost"], ["YOU@EXAMPLE.COM"], ["a@mail.example.org"]])(
    "gives no link for a reserved domain, which is the demo mailbox (%s)",
    (address) => {
      expect(gmailWebLink("abc123", address)).toBeUndefined();
    },
  );

  it.each([["abc/../x"], ["abc#x"], ["abc?x=1"], [""], ["FMfcgzQXJWDsK"], ["a".repeat(33)]])(
    "gives no link for an id that is not hex (%s)",
    (id) => {
      expect(gmailWebLink(id, "me@mail.test-domain.com")).toBeUndefined();
    },
  );
});

describe("webLink in search and get_thread", () => {
  function fakeApi(opts: { profile?: () => Promise<unknown> } = {}) {
    let profileCalls = 0;
    const thread = (id: string) => ({
      data: {
        messages: [{ id, labelIds: ["INBOX"], snippet: "s", payload: { headers: [{ name: "Subject", value: "x" }] } }],
      },
    });
    const api: any = {
      users: {
        getProfile: async () => {
          profileCalls++;
          return opts.profile ? opts.profile() : { data: { emailAddress: "me@mail.test-domain.com" } };
        },
        threads: {
          list: async () => ({ data: { threads: [{ id: "aa11" }, { id: "bb22" }] } }),
          get: async (req: any) => thread(req.id),
        },
      },
    };
    return { api: api as gmail_v1.Gmail, profileCalls: () => profileCalls };
  }

  it("gives every search hit a link into its own account", async () => {
    const { api } = fakeApi();
    const res = await new Gmail(api).search("in:inbox", 25);
    expect(res.threads.map((t) => t.webLink)).toEqual([
      "https://mail.google.com/mail/?authuser=me%40mail.test-domain.com#all/aa11",
      "https://mail.google.com/mail/?authuser=me%40mail.test-domain.com#all/bb22",
    ]);
  });

  it("gives get_thread a link, whatever the body mode", async () => {
    const { api } = fakeApi();
    const g = new Gmail(api);
    for (const opts of [true, false, { bodies: "none" as const }]) {
      expect((await g.getThread("aa11", opts)).webLink).toBe(
        "https://mail.google.com/mail/?authuser=me%40mail.test-domain.com#all/aa11",
      );
    }
  });

  // A Gmail wrapper is built per tool call around the one cached client: the address is read once
  // for that client, not once per call.
  it("reads the address once per client, not once per call", async () => {
    const { api, profileCalls } = fakeApi();
    await new Gmail(api).search("in:inbox", 25);
    await new Gmail(api).getThread("aa11");
    await new Gmail(api).search("in:inbox", 25);
    expect(profileCalls()).toBe(1);
  });

  it("leaves the link out, and the search intact, when the address cannot be read — and tries again next time", async () => {
    let fail = true;
    const { api, profileCalls } = fakeApi({
      profile: async () => {
        if (fail) throw Object.assign(new Error("backend error"), { code: 400 });
        return { data: { emailAddress: "me@mail.test-domain.com" } };
      },
    });
    const first = await new Gmail(api).search("in:inbox", 25);
    expect(first.threads).toHaveLength(2);
    expect(first.threads.every((t) => t.webLink === undefined)).toBe(true);

    fail = false;
    const second = await new Gmail(api).search("in:inbox", 25);
    expect(second.threads[0].webLink).toMatch(/authuser=me%40mail.test-domain.com/);
    expect(profileCalls()).toBe(2);
  });

  it("asks for no address when the search found nothing", async () => {
    const { api, profileCalls } = fakeApi();
    (api as any).users.threads.list = async () => ({ data: {} });
    expect((await new Gmail(api).search("in:inbox", 25)).threads).toEqual([]);
    expect(profileCalls()).toBe(0);
  });
});

describe("webLink in the demo", () => {
  // The demo's promise is that nothing reaches Gmail; a link into Gmail would be the one thing that did.
  it("gives the invented mailbox no link into the real Gmail", async () => {
    const { createDemoMailbox } = await import("../src/demo-api.js");
    const g = new Gmail(createDemoMailbox().api());
    const res = await g.search("in:inbox", 5);
    expect(res.threads.length).toBeGreaterThan(0);
    expect(res.threads.some((t) => "webLink" in t)).toBe(false);
    expect("webLink" in (await g.getThread(res.threads[0].threadId))).toBe(false);
  });
});
