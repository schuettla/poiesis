import { describe, expect, it } from "vitest";
import type { VaultLogin, VaultUse } from "./api";
import { closedLine, countLine, filterLogins, importedLine, listSubline, loginCount, previewLine, useChip, useGlyph, useLine } from "./vault";

const use = (over: Partial<VaultUse>): VaultUse => ({
  id: "u1",
  item_id: "i1",
  at: 0,
  action: "sign-in",
  outcome: "done",
  conversation_id: null,
  detail: "billing.example.com",
  chat_title: null,
  ...over,
});
const login = (over: Partial<VaultLogin>): VaultLogin => ({
  id: "i1",
  name: "Billing portal",
  origin: "https://billing.example.com",
  host: "billing.example.com",
  username: "demo@example.com",
  has_totp: false,
  created_at: 0,
  updated_at: 0,
  last_used_at: null,
  signs_in_without_asking: false,
  ...over,
});

describe("a login's log (VLT-UI-2)", () => {
  it("says what happened, with the website and never a value", () => {
    expect(useLine(use({}))).toBe("Signed in to billing.example.com");
    expect(useLine(use({ outcome: "failed" }))).toBe("Sign-in to billing.example.com did not work");
    expect(useLine(use({ outcome: "refused" }))).toBe("Refused to sign in on billing.example.com");
    expect(useLine(use({ action: "show", detail: "password" }))).toBe("You showed the password");
    expect(useLine(use({ action: "show", detail: "authenticator code" }))).toBe("You showed the authenticator code");
    expect(useLine(use({ action: "copy", detail: "password" }))).toBe("You copied the password");
    // A page that wanted a code the Vault does not keep: not a sign-in by Poiesis.
    expect(useLine(use({ outcome: "handed" }))).toBe("Handed the sign-in on billing.example.com to you for a code");
  });

  it("starts each row with a glyph for what kind of thing happened", () => {
    expect(useGlyph(use({}))).toBe("key");
    expect(useGlyph(use({ action: "code" }))).toBe("key");
    expect(useGlyph(use({ action: "show" }))).toBe("eye");
    expect(useGlyph(use({ action: "copy" }))).toBe("copy");
    expect(useGlyph(use({ action: "save" }))).toBe("add");
    expect(useGlyph(use({ action: "import" }))).toBe("import");
    expect(useGlyph(use({ action: "edit" }))).toBe("edit");
    expect(useGlyph(use({ action: "grant" }))).toBe("check");
  });

  it("marks what the person did themselves", () => {
    expect(useChip(use({ action: "save" }))).toBe("Saved by you");
    expect(useChip(use({ action: "copy" }))).toBe("You asked");
    expect(useChip(use({ action: "sign-in" }))).toBeNull();
  });
});

describe("the page's lines", () => {
  it("names the store when the key is gone", () => {
    expect(closedLine({ state: "closed", reason: "The Vault's key is missing from Windows Credential Manager" })).toBe(
      "The Vault's key is missing from Windows Credential Manager, so saved logins can't be opened. You can delete them."
    );
    expect(closedLine({ state: "open" })).toBeNull();
  });

  it("searches the name, the website and the username", () => {
    const all = [login({}), login({ id: "i2", name: "Shop", host: "shop.example.com", username: "sam" })];
    expect(filterLogins(all, "").length).toBe(2);
    expect(filterLogins(all, "billing").map((l) => l.id)).toEqual(["i1"]);
    expect(filterLogins(all, "SHOP.EXAMPLE").map((l) => l.id)).toEqual(["i2"]);
    expect(filterLogins(all, "sam").map((l) => l.id)).toEqual(["i2"]);
  });

  it("counts", () => {
    expect(loginCount(1)).toBe("1 login");
    expect(loginCount(12)).toBe("12 logins");
  });
  it("counts the matches while searching", () => {
    expect(countLine(3, 3, false)).toBe("3 logins");
    expect(countLine(1, 3, true)).toBe("1 of 3 logins");
    expect(countLine(0, 1, true)).toBe("0 of 1 login");
  });
  it("puts the username under the name in the list, never the name twice", () => {
    expect(listSubline(login({}))).toBe("demo@example.com");
    expect(listSubline(login({ username: "" }))).toBe("billing.example.com");
    expect(listSubline(login({ name: "discord.com", host: "discord.com", username: "" }))).toBe("");
  });
});

describe("importing", () => {
  it("says what the file holds", () => {
    expect(previewLine({ format: "Bitwarden", count: 38, skipped: 4, already: 0, names: [] })).toBe(
      "38 logins from Bitwarden. 4 skipped: no website or password."
    );
    expect(previewLine({ format: "Chrome", count: 1, skipped: 0, already: 1, names: [] })).toBe(
      "1 login from Chrome. 1 is already saved and stays as it is."
    );
  });

  it("says what it did", () => {
    expect(importedLine({ added: 2, keys_added: 0, already: 0, skipped: 0 })).toBe("Saved 2 logins.");
    expect(importedLine({ added: 1, keys_added: 1, already: 1, skipped: 0 })).toBe(
      "Saved 1 login. Added an authenticator key to logins you already had."
    );
  });
});
