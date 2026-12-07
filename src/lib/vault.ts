import type { VaultHealth, VaultImported, VaultImportPreview, VaultLogin, VaultUse } from "./api";

/** `VLT-UI-2`: the words for one row of a login's log. A value is never in a log, so these
 * name the action and the website only. */
export function useLine(u: VaultUse): string {
  const host = u.detail ?? "";
  switch (u.action) {
    case "sign-in":
      if (u.outcome === "failed") return host ? `Sign-in to ${host} did not work` : "A sign-in did not work";
      if (u.outcome === "refused") return host ? `Refused to sign in on ${host}` : "Refused to sign in";
      // The page wanted a code the Vault does not keep, so the sign-in went to the person.
      if (u.outcome === "handed") return host ? `Handed the sign-in on ${host} to you for a code` : "Handed a sign-in to you for a code";
      return host ? `Signed in to ${host}` : "Signed in";
    case "code":
      return "Typed the authenticator code";
    case "show":
      if (u.detail === "authenticator code") return "You showed the authenticator code";
      if (u.detail === "opened to edit") return "You opened the login to edit it";
      return "You showed the password";
    case "copy":
      return "You copied the password";
    case "save":
      return "Saved the login";
    case "import":
      return "Imported the login";
    case "edit":
      return "You changed the login";
    case "grant":
      return host ? `Signing in on ${host} was allowed for good` : "Signing in without asking was allowed";
  }
}

/** The glyph at the start of a row in the login's log: what kind of thing happened. */
export type UseGlyph = "key" | "eye" | "copy" | "add" | "import" | "edit" | "check";

export function useGlyph(u: VaultUse): UseGlyph {
  switch (u.action) {
    case "sign-in":
    case "code":
      return "key";
    case "show":
      return "eye";
    case "copy":
      return "copy";
    case "save":
      return "add";
    case "import":
      return "import";
    case "edit":
      return "edit";
    case "grant":
      return "check";
  }
}

/** The muted chip at the right of a row, when the person did it themselves. */
export function useChip(u: VaultUse): string | null {
  switch (u.action) {
    case "save":
    case "import":
      return "Saved by you";
    case "show":
    case "copy":
    case "edit":
    case "grant":
      return "You asked";
    default:
      return null;
  }
}

/** What the right column says when the Vault cannot be opened (`VLT-6`). */
export function closedLine(health: VaultHealth): string | null {
  return health.state === "closed" ? `${health.reason}, so saved logins can't be opened. You can delete them.` : null;
}

/** The list's search: the name, the website or the username. */
export function filterLogins(logins: VaultLogin[], query: string): VaultLogin[] {
  const q = query.trim().toLowerCase();
  if (!q) return logins;
  return logins.filter((l) => [l.name, l.host, l.username].some((t) => t.toLowerCase().includes(q)));
}

export function loginCount(n: number): string {
  return n === 1 ? "1 login" : `${n} logins`;
}

/** The count over the list. While searching it says how many of all the logins match. */
export function countLine(shown: number, total: number, searching: boolean): string {
  return searching ? `${shown} of ${loginCount(total)}` : loginCount(total);
}

/** The second line of a row in the list: the username, which tells two accounts on one site apart. The
 * website when there is no username, unless the name already says it. */
export function listSubline(l: VaultLogin): string {
  if (l.username) return l.username;
  return l.name === l.host ? "" : l.host;
}

/** What an import file holds, before anything is saved. */
export function previewLine(p: VaultImportPreview): string {
  const logins = p.count === 1 ? "1 login" : `${p.count} logins`;
  const kept = p.already > 0 ? (p.already === 1 ? " 1 is already saved and stays as it is." : ` ${p.already} are already saved and stay as they are.`) : "";
  const skipped = p.skipped > 0 ? ` ${p.skipped} skipped: no website or password.` : "";
  return `${logins} from ${p.format}.${skipped}${kept}`;
}

/** What an import did. */
export function importedLine(r: VaultImported): string {
  const added = r.added === 1 ? "Saved 1 login." : `Saved ${r.added} logins.`;
  const keys = r.keys_added > 0 ? ` Added ${r.keys_added === 1 ? "an authenticator key" : `${r.keys_added} authenticator keys`} to logins you already had.` : "";
  return added + keys;
}
