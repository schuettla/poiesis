/**
 * @vitest-environment jsdom
 *
 * `VLT-UI-3`: after the person signed in themselves, the panel offers to keep that login.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BrowserPanel from "./BrowserPanel";
import { useAppStore } from "../../lib/store";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const save = vi.fn();
const dismiss = vi.fn();
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  saveOfferedLogin: (id: string) => save(id),
  dismissLoginOffer: (id: string) => dismiss(id),
}));
vi.mock("../Conversation/ImageByPath", () => ({ default: () => null }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  save.mockReset();
  dismiss.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  useAppStore.setState({
    view: "chat",
    browserSessions: {
      c1: { title: "Sign in", domain: "discord.com", screenshot: null, trail: ["took the browser back from you"], closed: false, login_offer: "discord.com" },
    },
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? "";
const press = (label: string) =>
  act(async () => {
    Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)!.click();
  });

describe("the offer to keep a typed login", () => {
  it("asks once the person signed in, and says nothing else about it", async () => {
    await act(async () => root.render(<BrowserPanel conversationId="c1" />));
    expect(text()).toContain("You signed in to discord.com. Save that login to the Vault?");
    expect(text()).not.toMatch(/password/i);
  });

  it("saves, then says where it went", async () => {
    save.mockResolvedValue({ name: "discord.com" });
    await act(async () => root.render(<BrowserPanel conversationId="c1" />));
    await press("Save");
    expect(save).toHaveBeenCalledWith("c1");
    expect(text()).toContain("Saved as “discord.com”.");
    expect(text()).not.toContain("Save that login");
    await press("Open the Vault");
    expect(useAppStore.getState().view).toBe("vault");
  });

  it("drops it on Not now", async () => {
    await act(async () => root.render(<BrowserPanel conversationId="c1" />));
    await press("Not now");
    expect(dismiss).toHaveBeenCalledWith("c1");
    expect(text()).not.toContain("Save that login");
  });

  it("is not there without an offer", async () => {
    useAppStore.setState({
      browserSessions: { c1: { title: "", domain: "x.com", screenshot: null, trail: [], closed: false, login_offer: null } },
    } as never);
    await act(async () => root.render(<BrowserPanel conversationId="c1" />));
    expect(text()).not.toContain("Save that login");
  });
});
